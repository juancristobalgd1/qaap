// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { resolveQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import type * as Dockerode from 'dockerode';
import { QAAP_TENANT_RUNTIME_API_PATH } from '../common/qaap-cloud-api-types';
import { resolveQaapDockerLogConfig } from './qaap-docker-control-plane';
import { isInQaapDockerNamespace, qaapDockerName, qaapDockerNamespaceLabels } from './qaap-docker-namespace';
import { QAAP_AGENT_TOOLCHAIN_LABEL, QaapToolchainVolumeCleaner } from './qaap-toolchain-volume-cleaner';
import { QaapDockerOrchestrator, type QaapTaskSandboxPlacement, type QaapTenantBackendTarget } from './qaap-docker-orchestrator';
import { QaapTenantBackendContract } from './qaap-tenant-backend-contract';
import { QAAP_RUNSC_SANDBOX_PIDS_FACTOR } from './qaap-tenant-runtime';
import { QaapTenantRuntimeMetrics, type QaapTaskSandboxStartSource } from './qaap-tenant-runtime-metrics';
import {
    QAAP_TASK_SANDBOX_LINK_HEADER,
    QAAP_TASK_SANDBOX_LINK_PATH,
    QAAP_TASK_SANDBOX_REPLY_PATH,
    QaapTaskSandboxBrokerAuth,
    qaapTaskSandboxBrokerContainerName,
    type QaapTaskSandboxBrokerCreateArgs,
    type QaapTaskSandboxBrokerDestroyArgs,
    type QaapTaskSandboxBrokerListed,
    type QaapTaskSandboxBrokerPrepareArgs,
    type QaapTaskSandboxBrokerReply,
    type QaapTaskSandboxBrokerRequest,
    type QaapTaskSandboxBrokerSandbox,
} from './qaap-task-sandbox-broker-protocol';
import { QAAP_SANDBOX_EXEC_PORT, QAAP_SANDBOX_EXEC_READY_MARKER } from './qaap-task-sandbox-exec-protocol';

export const QAAP_TASK_SANDBOX_BROKER_LABEL = 'com.qaap.task-sandbox.broker';
const SANDBOX_LABEL = 'com.qaap.task-sandbox';
const WORKTREE_LABEL = 'com.qaap.task-sandbox.worktree';
const TOOLCHAIN_MOUNT = '/opt/qaap-agent';
const SANDBOX_HOME = '/tmp/qaap-home';
const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const EXEC_SERVER_FILE = 'qaap-task-sandbox-exec-server.js';
/** Directory inside the toolchain volume (the volume itself is mounted at TOOLCHAIN_MOUNT). */
const TOOLCHAIN_VERSION = 'current';
const READY_TIMEOUT_MS = 30_000;
const LINK_SYNC_MS = 2_000;
const LINK_BACKOFF_MAX_MS = 60_000;
const ORPHAN_GRACE_MS = 60_000;
const TOOLCHAIN_CLEAN_MS = 24 * 60 * 60 * 1000;
const SWEEP_MS = 60_000;
const PULL_WINDOW_MS = 24 * 60 * 60_000;
const DEFAULT_ARCHIVE_TTL_MS = 24 * 60 * 60_000;
const IMAGE_REFERENCE = /^[a-z0-9][a-z0-9._\-/:@]{0,254}$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HOME_LINK_NAME = /^\.[A-Za-z0-9._-]{1,64}$/;
/** Never settable from a devcontainer: they steer the exec server, the egress route or the toolchain. */
const RESERVED_ENV = /^(HOME|PATH|QAAP_.*|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|NODE_OPTIONS|LD_.*)$/;

interface BrokerLink {
    readonly target: QaapTenantBackendTarget;
    readonly request: http.ClientRequest;
    readonly seen: Set<string>;
}

interface LinkHealth {
    failures: number;
    retryAt: number;
    /** Last failure reported, so each state change is logged once. */
    failing?: string;
}

type HomeLinks = Array<{ name: string; target: string }>;

/** The tenant's ready, unassigned sandbox (doc/qaap-task-sandbox.md, "Spare sandbox"). */
interface SpareSandbox {
    readonly name: string;
    readonly token: string;
    readonly image: string;
    readonly toolchain: string;
    /** The HOME links its exec server linked at start: only a create asking for the same ones adopts it. */
    readonly homeLinksKey: string;
}

interface TenantPulls {
    active: number;
    readonly startedAt: number[];
}

/**
 * Control-plane broker for task sandboxes in production (`QAAP_BACKEND_PER_TENANT=1`,
 * doc/qaap-task-sandbox.md). Tenant backends have no Docker socket; they ask this broker over a
 * link it opens to each of them (see `qaap-task-sandbox-broker-protocol.ts`). The broker accepts
 * only these operations, each scoped to the tenant whose link carried it:
 *
 * - `create`: a worktree root that must lie strictly inside that tenant's own trees. The sandbox
 *   runs on the tenant's internal network with the tenant's fixed roots bound at the paths the
 *   tenant backend sees, the tenant uid, hardened like tenant workers, and the exec server from
 *   the read-only toolchain volume as its entrypoint.
 * - `destroy` / `list`: only containers labelled with that tenant.
 *
 * - `prepare`: the HOME links the tenant's next sandboxes will ask for, so one spare sandbox can
 *   be kept ready for them.
 *
 * The tenant cannot choose mounts, uid, network, capabilities or the entrypoint.
 *
 * Startup (doc/qaap-task-sandbox.md, "Startup budget"): `onStart` populates the toolchain volume of
 * every Docker node before any task asks, and each tenant keeps one spare sandbox started in the
 * background, which the next base-image create adopts by renaming it.
 */
@injectable()
export class QaapTaskSandboxBroker implements BackendApplicationContribution {

    @inject(QaapDockerOrchestrator) @optional()
    protected readonly orchestrator?: QaapDockerOrchestrator;

    @inject(QaapTenantRuntimeMetrics) @optional()
    protected readonly runtimeMetrics?: QaapTenantRuntimeMetrics;

    protected readonly links = new Map<string, BrokerLink>();
    protected readonly toolchains = new Map<string, Promise<string>>();
    /** Toolchain volumes this backend filled or is filling: never cleaned up while it runs. */
    protected readonly toolchainVolumes = new Set<string>();
    protected readonly toolchainCleaner = new QaapToolchainVolumeCleaner(volume => this.toolchainVolumes.has(volume));
    protected toolchainCleanTimer: ReturnType<typeof setInterval> | undefined;
    protected readonly backgroundPulls = new Map<string, Promise<void>>();
    /** Tenants that got sandboxes here, with the time their backend was last seen routed. */
    protected readonly tenantsWithSandboxes = new Map<string, number>();
    protected readonly linkHealth = new Map<string, LinkHealth>();
    /** Per-sandbox exec tokens. Never written into the container's Env (see runSandbox). */
    protected readonly tokens = new Map<string, string>();
    /** Checks in a row of an older sandbox whose tenant backend did not answer, per sandbox name (keep-serving only). */
    protected readonly unansweredChecks = new Map<string, number>();
    protected readonly maxUnansweredChecks = 3;
    protected readonly tenantLocks = new Map<string, Promise<unknown>>();
    protected readonly tenantPulls = new Map<string, TenantPulls>();
    protected readonly spares = new Map<string, SpareSandbox>();
    /** Worktree roots of adopted spares: their label still names the spare's placeholder root. */
    protected readonly adoptedRoots = new Map<string, string>();
    /** Distinct key per Docker node client, so each node gets its own toolchain volume. */
    protected readonly dockerKeys = new WeakMap<Dockerode, number>();
    protected dockerKeyCount = 0;
    /** The boot-time toolchain population of every node (resolved when all of them settled). */
    toolchainPrewarm: Promise<void> | undefined;
    protected syncTimer: ReturnType<typeof setInterval> | undefined;
    protected sweepTimer: ReturnType<typeof setInterval> | undefined;

    isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
        return /^(1|true)$/i.test(env.QAAP_TASK_SANDBOX?.trim() ?? '')
            && !/^(1|true)$/i.test(env.QAAP_TENANT_BACKEND_MODE?.trim() ?? '')
            && !!this.orchestrator?.isBackendPerTenantEnabled();
    }

    onStart(): void {
        if (!this.isEnabled()) {
            return;
        }
        this.toolchainPrewarm = this.prewarmToolchains();
        void this.toolchainPrewarm.then(() => this.cleanToolchains());
        this.toolchainCleanTimer = setInterval(() => void this.cleanToolchains(), TOOLCHAIN_CLEAN_MS);
        this.toolchainCleanTimer.unref?.();
        this.syncTimer = setInterval(() => this.syncLinks(), LINK_SYNC_MS);
        this.syncTimer.unref?.();
        const sweep = (): void => {
            this.sweep().catch(error => console.warn(`[qaap-task-sandbox] sandbox sweep failed: ${(error as Error).message}`));
        };
        sweep();
        this.sweepTimer = setInterval(sweep, SWEEP_MS);
        this.sweepTimer.unref?.();
    }

    onStop(): void {
        if (this.toolchainCleanTimer) {
            clearInterval(this.toolchainCleanTimer);
        }
        if (this.syncTimer) {
            clearInterval(this.syncTimer);
        }
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
        }
        for (const link of this.links.values()) {
            link.request.destroy();
        }
        this.links.clear();
    }

    /** Open a link to every routed tenant backend that has none; reap sandboxes of tenants that went away. */
    syncLinks(now = Date.now()): void {
        const targets = this.orchestrator?.listTenantBackendTargets() ?? [];
        const routed = new Set<string>();
        for (const target of targets) {
            const tenant = target.tenantLogin.trim().toLowerCase();
            routed.add(tenant);
            if (this.tenantsWithSandboxes.has(tenant)) {
                this.tenantsWithSandboxes.set(tenant, now);
            }
            const link = this.links.get(tenant);
            if (link && (link.target.containerId !== target.containerId || link.target.port !== target.port)) {
                link.request.destroy();
                this.links.delete(tenant);
            }
            if (!this.links.has(tenant) && now >= (this.linkHealth.get(tenant)?.retryAt ?? 0)) {
                this.openLink(target);
            }
        }
        for (const [tenant, lastSeen] of this.tenantsWithSandboxes) {
            if (!routed.has(tenant) && now - lastSeen > ORPHAN_GRACE_MS) {
                this.linkHealth.delete(tenant);
                // The tenant backend was stopped or destroyed: its linger timers died with it.
                this.tenantsWithSandboxes.delete(tenant);
                this.removeTenantSandboxes(tenant).catch(error =>
                    console.warn(`[qaap-task-sandbox] reaping sandboxes of ${tenant} failed: ${(error as Error).message}`));
            }
        }
    }

    /**
     * Docker is the source of truth after a restart: every tenant that still has broker sandboxes
     * enters orphan tracking (its grace period starts now), and expired archives are removed.
     */
    async sweep(now = Date.now()): Promise<void> {
        const containers = await this.orchestrator?.listTaskSandboxContainers() ?? [];
        const ttl = this.nonNegativeInt('QAAP_TASK_SANDBOX_ARCHIVE_TTL_MS', DEFAULT_ARCHIVE_TTL_MS);
        for (const container of containers) {
            if (!this.tenantsWithSandboxes.has(container.tenantLogin)) {
                this.tenantsWithSandboxes.set(container.tenantLogin, now);
            }
            const archivedAt = this.archivedAt(container.name);
            if (archivedAt !== undefined && !container.running && now - archivedAt > ttl) {
                const placement = await this.orchestrator!.taskSandboxPlacement(container.tenantLogin);
                await placement.docker.getContainer(container.name).remove({ force: true }).catch(() => undefined);
            }
        }
    }

    protected openLink(target: QaapTenantBackendTarget): void {
        const tenant = target.tenantLogin.trim().toLowerCase();
        let probe: string;
        try {
            probe = QaapTaskSandboxBrokerAuth.createLinkProbe(tenant, this.orchestrator!.getTenantBackendAssertionSecret(tenant));
        } catch {
            return;
        }
        let responded = false;
        const request = http.get({
            host: target.host,
            port: target.port,
            path: `${QAAP_TENANT_RUNTIME_API_PATH}${QAAP_TASK_SANDBOX_LINK_PATH}`,
            headers: { [QAAP_TASK_SANDBOX_LINK_HEADER]: probe, ...this.connectionCookie(tenant) },
        }, response => {
            responded = true;
            if (response.statusCode !== 200) {
                response.resume();
                this.linkFailed(tenant, `HTTP ${response.statusCode}`);
                request.destroy();
                return;
            }
            this.linkUp(tenant);
            response.setEncoding('utf8');
            let buffered = '';
            response.on('data', (chunk: string) => {
                buffered += chunk;
                let newline = buffered.indexOf('\n');
                while (newline >= 0) {
                    const line = buffered.slice(0, newline).trim();
                    buffered = buffered.slice(newline + 1);
                    if (line) {
                        this.onLinkMessage(link, line);
                    }
                    newline = buffered.indexOf('\n');
                }
                if (buffered.length > 1024 * 1024) {
                    request.destroy();
                }
            });
            response.on('end', () => request.destroy());
        });
        const link: BrokerLink = { target, request, seen: new Set() };
        const drop = (): void => {
            if (this.links.get(tenant) === link) {
                this.links.delete(tenant);
            }
        };
        request.on('error', error => {
            if (!responded) {
                this.linkFailed(tenant, error.message);
            }
            drop();
        });
        request.on('close', drop);
        this.links.set(tenant, link);
    }

    /** Exponential backoff per tenant (capped), logged once per state change. */
    protected linkFailed(tenant: string, reason: string, now = Date.now()): void {
        const health = this.linkHealth.get(tenant) ?? { failures: 0, retryAt: 0 };
        health.failures++;
        health.retryAt = now + Math.min(LINK_SYNC_MS * 2 ** (health.failures - 1), LINK_BACKOFF_MAX_MS);
        if (health.failing !== reason) {
            console.warn(`[qaap-task-sandbox] cannot link to ${tenant}'s backend (${reason}); retrying with backoff`);
            health.failing = reason;
        }
        this.linkHealth.set(tenant, health);
    }

    protected linkUp(tenant: string): void {
        const health = this.linkHealth.get(tenant);
        if (health?.failing) {
            console.info(`[qaap-task-sandbox] link to ${tenant}'s backend restored`);
        }
        this.linkHealth.delete(tenant);
    }

    /** Linked-to-backoff state of a tenant (for specs and diagnostics). */
    linkRetryAt(tenant: string): number | undefined {
        return this.linkHealth.get(tenant)?.retryAt;
    }

    protected onLinkMessage(link: BrokerLink, line: string): void {
        let message: unknown;
        try {
            message = JSON.parse(line);
        } catch {
            return;
        }
        if ((message as { type?: unknown }).type !== 'request') {
            return;
        }
        const tenant = link.target.tenantLogin.trim().toLowerCase();
        const secret = this.orchestrator!.getTenantBackendAssertionSecret(tenant);
        if (!QaapTaskSandboxBrokerAuth.verifyRequest(message, tenant, secret) || link.seen.has(message.id)) {
            console.warn(`[qaap-task-sandbox] rejected an unsigned, stale or replayed sandbox request on ${tenant}'s link`);
            return;
        }
        link.seen.add(message.id);
        if (link.seen.size > 4096) {
            link.seen.clear();
        }
        this.handle(tenant, message)
            .then(result => this.reply(link.target, { id: message.id, ok: true, result }))
            .catch(error => this.reply(link.target, { id: message.id, ok: false, error: (error as Error).message }));
    }

    async handle(tenant: string, request: Pick<QaapTaskSandboxBrokerRequest, 'op' | 'args'>): Promise<unknown> {
        if (request.op === 'create') {
            return this.create(tenant, request.args as QaapTaskSandboxBrokerCreateArgs);
        }
        if (request.op === 'prepare') {
            await this.prepare(tenant, request.args as QaapTaskSandboxBrokerPrepareArgs);
            return { ok: true };
        }
        if (request.op === 'destroy') {
            await this.destroy(tenant, request.args as QaapTaskSandboxBrokerDestroyArgs);
            return { ok: true };
        }
        return this.list(tenant);
    }

    protected reply(target: QaapTenantBackendTarget, reply: QaapTaskSandboxBrokerReply): void {
        const tenant = target.tenantLogin.trim().toLowerCase();
        const body = JSON.stringify(reply);
        const request = http.request({
            host: target.host,
            port: target.port,
            method: 'POST',
            path: `${QAAP_TENANT_RUNTIME_API_PATH}${QAAP_TASK_SANDBOX_REPLY_PATH}`,
            timeout: 10_000,
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
                [QAAP_TASK_SANDBOX_LINK_HEADER]: QaapTaskSandboxBrokerAuth.createLinkProbe(tenant, this.orchestrator!.getTenantBackendAssertionSecret(tenant)),
                ...this.connectionCookie(tenant),
            },
        }, response => response.resume());
        request.on('timeout', () => request.destroy());
        request.on('error', error => console.warn(`[qaap-task-sandbox] reply to ${tenant} failed: ${error.message}`));
        request.end(body);
    }

    protected connectionCookie(tenant: string): Record<string, string> {
        const token = this.orchestrator?.getTenantBackendConnectionToken(tenant);
        return token ? { cookie: `theia-connection-token=${encodeURIComponent(token)}` } : {};
    }

    // ─── Operations ──────────────────────────────────────────────────────────────────────────────

    async create(tenant: string, args: QaapTaskSandboxBrokerCreateArgs): Promise<QaapTaskSandboxBrokerSandbox> {
        const started = Date.now();
        const placement = await this.orchestrator!.taskSandboxPlacement(tenant, { forCreate: true });
        const root = this.validateRoot(placement, args?.root);
        const homeLinks = this.validateHomeLinks(placement, args?.homeLinks);
        const containerEnv = this.validateContainerEnv(args?.devcontainer?.containerEnv);
        const requestedImage = this.validateImage(args?.devcontainer?.image);
        // Serialized per tenant: the limit check and the create must not interleave.
        const sandbox = await this.withTenantLock(tenant, () => this.createLocked(tenant, started, placement, root, homeLinks, containerEnv, requestedImage));
        // Resolved on every create, reuse included, so a restarted backend gets its current address.
        const backendHost = await this.backendHostFor(tenant, placement);
        return backendHost ? { ...sandbox, backendHost } : sandbox;
    }

    /**
     * The tenant backend's address on the tenant's INTERNAL network. Same reason as
     * {@link execServerHost}: the name may resolve to the direct-egress address, where container
     * traffic is dropped. Undefined when the backend is unknown or has no address there.
     */
    protected async backendHostFor(tenant: string, placement: QaapTaskSandboxPlacement): Promise<string | undefined> {
        const target = this.orchestrator?.getTenantBackendTarget(tenant);
        if (!target) {
            return undefined;
        }
        const inspect = await placement.docker.getContainer(target.containerId).inspect().catch(() => undefined);
        return inspect?.NetworkSettings?.Networks?.[placement.network]?.IPAddress?.trim() || undefined;
    }

    /** Whether a running sandbox was created from another image than a create would use now (keep-serving only). */
    protected async isOlderSandboxImage(
        docker: Dockerode, existing: Dockerode.ContainerInspectInfo, requestedImage: string | undefined, placement: QaapTaskSandboxPlacement,
    ): Promise<boolean> {
        const wanted = requestedImage && await this.imagePresent(docker, requestedImage) ? requestedImage : placement.image;
        return !!existing.Config?.Image && existing.Config.Image !== wanted;
    }

    /**
     * Replaces an older sandbox only when its tenant backend says no task runs. A busy answer fails the create, and any
     * answer resets the count. A backend that does not answer fails the create for the first three checks in a row
     * (the caller retries); the fourth check counts it as not busy and the sandbox is replaced. Nothing else is removed.
     */
    protected async waitForOlderSandbox(tenant: string, name: string): Promise<void> {
        const status = await this.orchestrator?.probeTenantBackendBusy(tenant).catch(() => undefined);
        if (status?.busy) {
            this.unansweredChecks.delete(name);
            throw new Error(`Sandbox ${name} runs an older image while a task of ${tenant} runs; it is replaced once the task has ended. Try again then.`);
        }
        if (!status) {
            const checks = (this.unansweredChecks.get(name) ?? 0) + 1;
            this.unansweredChecks.set(name, checks);
            if (checks <= this.maxUnansweredChecks) {
                throw new Error(`Sandbox ${name} runs an older image and the tenant backend did not answer (check ${checks} of ${this.maxUnansweredChecks}). `
                    + `Try again; after ${this.maxUnansweredChecks} unanswered checks it is replaced.`);
            }
            console.warn(`[qaap-task-sandbox] the tenant backend of ${tenant} did not answer ${this.maxUnansweredChecks} checks: `
                + `replacing ${name}, which runs an older image`);
        } else {
            console.info(`[qaap-task-sandbox] replacing ${name}: it runs an older image and no task of ${tenant} is running`);
        }
        this.unansweredChecks.delete(name);
    }

    protected async createLocked(
        tenant: string, started: number, placement: QaapTaskSandboxPlacement, root: string,
        homeLinks: Array<{ name: string; target: string }>, containerEnv: Record<string, string>, requestedImage: string | undefined,
    ): Promise<QaapTaskSandboxBrokerSandbox> {
        const docker = placement.docker;
        const name = this.containerName(tenant, root);
        const existing = await this.inspect(docker, name);
        if (existing) {
            if (!this.ownedBy(existing, tenant)) {
                throw new Error(`Sandbox ${name} is not owned by this tenant.`);
            }
            const existingToken = this.tokens.get(name);
            if (existing.State?.Running && !existing.State.Paused && existingToken && this.runtimeMatches(existing, placement)) {
                // Keep-serving only (point 4 of the review): a running sandbox of an older image is replaced once no task of
                // its tenant runs in it. Until then this create fails with a retryable error (see waitForOlderSandbox).
                const older = QaapTenantBackendContract.isKeepServingEnabled() && await this.isOlderSandboxImage(docker, existing, requestedImage, placement);
                if (!older) {
                    this.runtimeMetrics?.recordTaskSandboxStart('reused', 0);
                    return this.describe(name, root, existingToken, existing.Config?.Image ?? placement.image, placement, 0, false, existing, 'reused');
                }
                await this.waitForOlderSandbox(tenant, name);
            }
            // Stopped, paused, or created before this control plane started (its token is gone), or replaced above: recreate.
            await docker.getContainer(name).remove({ force: true });
            this.tokens.delete(name);
        }
        await this.enforceLimit(docker, tenant);
        const toolchain = await this.ensureToolchain(placement);
        const image = requestedImage && await this.imagePresent(docker, requestedImage) ? requestedImage : placement.image;
        if (requestedImage && image !== requestedImage) {
            const refused = this.startBackgroundPull(docker, requestedImage, tenant);
            console.warn(`[qaap-task-sandbox] devcontainer image ${requestedImage} not present; `
                + `${refused ? `not pulling it (${refused})` : 'pulling it in the background'}, using the base image for now`);
        }
        // Only a plain base-image sandbox is interchangeable: a devcontainer's env is set at create time.
        if (image === placement.image && !Object.keys(containerEnv).length) {
            const adopted = await this.adoptSpare(tenant, placement, name, root, toolchain, homeLinks);
            this.scheduleSpare(tenant, homeLinks);
            if (adopted) {
                return this.started(tenant, root, this.describe(name, root, adopted.token, placement.image, placement, Date.now() - started, true, adopted.inspect, 'spare'));
            }
        }
        const token = crypto.randomBytes(32).toString('base64url');
        try {
            await this.runSandbox(placement, name, tenant, root, image, toolchain, token, homeLinks, containerEnv);
        } catch (error) {
            if (image === placement.image) {
                throw error;
            }
            // Typically a musl or glibc-less devcontainer image the toolchain's node cannot run on.
            console.warn(`[qaap-task-sandbox] ${image} cannot run the exec server (${(error as Error).message}); falling back to the base image`);
            await docker.getContainer(name).remove({ force: true }).catch(() => undefined);
            await this.runSandbox(placement, name, tenant, root, placement.image, toolchain, token, homeLinks, containerEnv);
            this.tokens.set(name, token);
            return this.started(tenant, root, this.describe(name, root, token, placement.image, placement, Date.now() - started, true, await this.inspect(docker, name), 'cold'));
        }
        this.tokens.set(name, token);
        return this.started(tenant, root, this.describe(name, root, token, image, placement, Date.now() - started, true, await this.inspect(docker, name), 'cold'));
    }

    protected started(tenant: string, root: string, sandbox: QaapTaskSandboxBrokerSandbox): QaapTaskSandboxBrokerSandbox {
        this.tenantsWithSandboxes.set(tenant, Date.now());
        const source = sandbox.source ?? 'cold';
        this.runtimeMetrics?.recordTaskSandboxStart(source, sandbox.startupMs);
        console.info(`[qaap-task-sandbox] broker ${source === 'spare' ? 'handed out the spare as' : 'started'} ${sandbox.name} `
            + `for ${tenant} ${root} (image ${sandbox.image}) in ${sandbox.startupMs} ms`);
        return sandbox;
    }

    // ─── Spare sandbox ───────────────────────────────────────────────────────────────────────────

    /** `prepare` from a tenant backend whose link came up: keep a spare ready for its HOME links. */
    async prepare(tenant: string, args: QaapTaskSandboxBrokerPrepareArgs): Promise<void> {
        const placement = await this.orchestrator!.taskSandboxPlacement(tenant);
        this.scheduleSpare(tenant, this.validateHomeLinks(placement, args?.homeLinks));
    }

    /** Off with `QAAP_TASK_SANDBOX_SPARE=0`. */
    protected isSpareEnabled(): boolean {
        return !/^(0|false|off)$/i.test(process.env.QAAP_TASK_SANDBOX_SPARE?.trim() ?? '');
    }

    spareName(tenant: string): string {
        const hash = crypto.createHash('sha256').update(`task-sandbox-spare\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`qaap-task-spare-${hash}`);
    }

    /** Queue a spare refill behind the tenant's current operation (background: never awaited by a create). */
    protected scheduleSpare(tenant: string, homeLinks: HomeLinks): void {
        if (!this.isSpareEnabled()) {
            return;
        }
        this.withTenantLock(tenant, () => this.ensureSpareLocked(tenant, homeLinks)).catch(error =>
            console.warn(`[qaap-task-sandbox] could not prepare a spare sandbox for ${tenant}: ${(error as Error).message}`));
    }

    /**
     * Start the tenant's spare if it has none fit for `homeLinks`. It is an ordinary broker sandbox
     * (same mounts, uid, hardening and networks as {@link runSandbox} gives every sandbox of this
     * tenant) that no task owns yet: the tenant's `list` does not show it, the per-tenant cap does
     * not count it, and the orphan reaper removes it with the tenant's other sandboxes.
     */
    protected async ensureSpareLocked(tenant: string, homeLinks: HomeLinks): Promise<void> {
        const placement = await this.orchestrator!.taskSandboxPlacement(tenant);
        const docker = placement.docker;
        const name = this.spareName(tenant);
        const homeLinksKey = JSON.stringify(homeLinks);
        const known = this.spares.get(tenant);
        const existing = await this.inspect(docker, name);
        if (known && known.homeLinksKey === homeLinksKey && known.image === placement.image && existing?.State?.Running && !existing.State.Paused) {
            return;
        }
        if (existing) {
            if (!this.ownedBy(existing, tenant)) {
                throw new Error(`Sandbox ${name} is not owned by this tenant.`);
            }
            // Stale links or image, stopped, or left by a previous control plane (its token is gone).
            await docker.getContainer(name).remove({ force: true });
        }
        this.spares.delete(tenant);
        // At the cap no create can succeed anyway: a spare would only hold memory.
        if ((await this.list(tenant)).filter(sandbox => !sandbox.archived).length >= this.positiveInt('QAAP_TASK_SANDBOX_MAX_PER_TENANT', 8)) {
            return;
        }
        const started = Date.now();
        const toolchain = await this.ensureToolchain(placement);
        const token = crypto.randomBytes(32).toString('base64url');
        const placeholderRoot = placement.roots.find(entry => entry.kind === 'repos')!.backendPath;
        try {
            await this.runSandbox(placement, name, tenant, placeholderRoot, placement.image, toolchain, token, homeLinks, {});
        } catch (error) {
            this.runtimeMetrics?.recordSpareSandbox(false, Date.now() - started);
            await docker.getContainer(name).remove({ force: true }).catch(() => undefined);
            throw error;
        }
        this.spares.set(tenant, { name, token, image: placement.image, toolchain, homeLinksKey });
        this.tenantsWithSandboxes.set(tenant, Date.now());
        this.runtimeMetrics?.recordSpareSandbox(true, Date.now() - started);
        console.info(`[qaap-task-sandbox] broker prepared spare ${name} for ${tenant} in ${Date.now() - started} ms`);
    }

    /**
     * Hand the tenant's spare out as `name`: rename it (a running container keeps its processes,
     * addresses and exec token) and record `root`. Undefined when there is no spare fit for this
     * create; a spare that is not running is removed so the refill starts a fresh one.
     */
    protected async adoptSpare(
        tenant: string, placement: QaapTaskSandboxPlacement, name: string, root: string, toolchain: string, homeLinks: HomeLinks,
    ): Promise<{ token: string; inspect: Dockerode.ContainerInspectInfo | undefined } | undefined> {
        const spare = this.spares.get(tenant);
        if (!spare || spare.homeLinksKey !== JSON.stringify(homeLinks) || spare.image !== placement.image || spare.toolchain !== toolchain) {
            return undefined;
        }
        this.spares.delete(tenant);
        const docker = placement.docker;
        const inspect = await this.inspect(docker, spare.name).catch(() => undefined);
        try {
            if (!inspect || !this.ownedBy(inspect, tenant) || !inspect.State?.Running || inspect.State.Paused) {
                throw new Error('the spare is not running');

            }
            await docker.getContainer(spare.name).rename({ name });
        } catch (error) {
            console.warn(`[qaap-task-sandbox] could not hand out spare ${spare.name} for ${tenant} (${(error as Error).message}); starting a new sandbox`);
            if (inspect) {
                await docker.getContainer(spare.name).remove({ force: true }).catch(() => undefined);
            }
            return undefined;
        }
        this.tokens.set(name, spare.token);
        this.adoptedRoots.set(name, root);
        return { token: spare.token, inspect: await this.inspect(docker, name) };
    }

    async destroy(tenant: string, args: QaapTaskSandboxBrokerDestroyArgs): Promise<void> {
        const name = typeof args?.name === 'string' ? args.name : '';
        const placement = await this.orchestrator!.taskSandboxPlacement(tenant);
        await this.withTenantLock(tenant, async () => {
            const inspect = name ? await this.inspect(placement.docker, name) : undefined;
            if (!inspect) {
                return;
            }
            if (!this.ownedBy(inspect, tenant)) {
                throw new Error(`Sandbox ${name} is not owned by this tenant.`);
            }
            this.tokens.delete(name);
            this.adoptedRoots.delete(name);
            if (name === this.spareName(tenant)) {
                this.spares.delete(tenant);
            }
            const container = placement.docker.getContainer(name);
            if (args.mode === 'archive' && this.archivedAt(name) === undefined) {
                await container.stop({ t: 5 }).catch(() => undefined);
                await container.rename({ name: `${name}-archived-${Date.now()}` }).catch(() => undefined);
                await this.trimArchives(placement.docker, tenant);
            } else {
                await container.remove({ force: true });
            }
        });
    }

    /** Keep at most QAAP_TASK_SANDBOX_MAX_ARCHIVES_PER_TENANT archives (newest first). */
    protected async trimArchives(docker: Dockerode, tenant: string): Promise<void> {
        const max = this.nonNegativeInt('QAAP_TASK_SANDBOX_MAX_ARCHIVES_PER_TENANT', 3);
        const archives = (await this.list(tenant))
            .map(sandbox => ({ name: sandbox.name, at: this.archivedAt(sandbox.name) }))
            .filter((sandbox): sandbox is { name: string; at: number } => sandbox.at !== undefined)
            .sort((left, right) => right.at - left.at);
        for (const archive of archives.slice(max)) {
            await docker.getContainer(archive.name).remove({ force: true }).catch(() => undefined);
        }
    }

    protected archivedAt(name: string): number | undefined {
        const match = /-archived-(\d+)$/.exec(name);
        return match ? Number(match[1]) : undefined;
    }

    protected async withTenantLock<T>(tenant: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.tenantLocks.get(tenant) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(operation);
        const settled = next.catch(() => undefined);
        this.tenantLocks.set(tenant, settled);
        settled.then(() => {
            if (this.tenantLocks.get(tenant) === settled) {
                this.tenantLocks.delete(tenant);
            }
        });
        return next;
    }

    /** The tenant's sandboxes; its spare only with `includeSpare` (no task owns it, so the tenant never sees it). */
    async list(tenant: string, includeSpare = false): Promise<QaapTaskSandboxBrokerListed[]> {
        const placement = await this.orchestrator!.taskSandboxPlacement(tenant);
        const spare = this.spareName(tenant);
        const containers = await placement.docker.listContainers({
            all: true,
            filters: { label: [`${QAAP_TASK_SANDBOX_BROKER_LABEL}=true`, `com.qaap.tenant-login=${tenant}`] },
        });
        // Another control plane on the same daemon (staging next to production) owns its own sandboxes.
        return containers.filter(container => isInQaapDockerNamespace(container.Labels ?? {})).map(container => {
            const name = (container.Names?.[0] ?? '').replace(/^\//, '');
            return {
                name,
                root: this.adoptedRoots.get(name) ?? container.Labels?.[WORKTREE_LABEL] ?? '',
                running: container.State === 'running',
                archived: name.includes('-archived-'),
            };
        }).filter(sandbox => includeSpare || sandbox.name !== spare);
    }

    async removeTenantSandboxes(tenant: string): Promise<number> {
        const placement = await this.orchestrator!.taskSandboxPlacement(tenant);
        let removed = 0;
        this.spares.delete(tenant);
        for (const sandbox of await this.list(tenant, true)) {
            if (!sandbox.archived) {
                await placement.docker.getContainer(sandbox.name).remove({ force: true }).catch(() => undefined);
                removed++;
            }
        }
        return removed;
    }

    // ─── Validation ──────────────────────────────────────────────────────────────────────────────

    /**
     * The worktree root as the tenant backend sees it, strictly inside one of the tenant's own
     * repos/worktrees/parallel trees, existing as a real directory (not a symlink) for this
     * control plane. Only used as the exec cwd and a label: it is never a bind source.
     */
    validateRoot(placement: QaapTaskSandboxPlacement, raw: unknown): string {
        if (typeof raw !== 'string' || !raw.startsWith('/') || raw.includes('\u0000') || raw.length > 4096) {
            throw new Error('Sandbox root must be an absolute path.');
        }
        const root = path.posix.normalize(raw).replace(/\/+$/, '');
        if (root !== raw.replace(/\/+$/, '') || root.split('/').includes('..')) {
            throw new Error('Sandbox root must be a normalized path.');
        }
        const owner = placement.roots.find(candidate => candidate.kind !== 'tenant-config' && root.startsWith(`${candidate.backendPath}/`));
        if (!owner) {
            throw new Error(`Sandbox root ${root} is not inside this tenant's repositories or worktrees.`);
        }
        const hostPath = path.join(owner.hostPath, ...root.slice(owner.backendPath.length + 1).split('/'));
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(hostPath);
        } catch {
            throw new Error(`Sandbox root ${root} does not exist.`);
        }
        if (!stat.isDirectory()) {
            throw new Error(`Sandbox root ${root} is not a directory.`);
        }
        return root;
    }

    protected validateHomeLinks(placement: QaapTaskSandboxPlacement, raw: unknown): Array<{ name: string; target: string }> {
        const config = placement.roots.find(candidate => candidate.kind === 'tenant-config')!;
        const links: Array<{ name: string; target: string }> = [];
        for (const entry of Array.isArray(raw) ? raw.slice(0, 64) : []) {
            const name = (entry as { name?: unknown }).name;
            const target = (entry as { target?: unknown }).target;
            if (typeof name !== 'string' || !HOME_LINK_NAME.test(name) || typeof target !== 'string') {
                continue;
            }
            const normalized = path.posix.normalize(target);
            // A symlink is resolved inside the sandbox's own mount namespace, but keep it to the tenant storage.
            if (normalized === target && normalized.startsWith(`${config.backendPath}/`) && !normalized.split('/').includes('..')) {
                links.push({ name, target: normalized });
            }
        }
        return links;
    }

    protected validateContainerEnv(raw: unknown): Record<string, string> {
        const env: Record<string, string> = {};
        if (!raw || typeof raw !== 'object') {
            return env;
        }
        for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 64)) {
            if (ENV_NAME.test(key) && !RESERVED_ENV.test(key) && typeof value === 'string' && value.length <= 4096 && !value.includes('\u0000')) {
                env[key] = value;
            }
        }
        return env;
    }

    protected validateImage(raw: unknown): string | undefined {
        if (raw === undefined) {
            return undefined;
        }
        if (typeof raw !== 'string' || !IMAGE_REFERENCE.test(raw) || raw.includes('..')) {
            throw new Error('Invalid devcontainer image reference.');
        }
        return raw;
    }

    // ─── Docker ──────────────────────────────────────────────────────────────────────────────────

    /** A sandbox from before a runtime change, or with a stale Squid address, is recreated rather than reused. */
    protected runtimeMatches(inspect: Dockerode.ContainerInspectInfo, placement: QaapTaskSandboxPlacement): boolean {
        const host = (inspect as Dockerode.ContainerInspectInfo & { HostConfig?: { Runtime?: string; CgroupParent?: string; ExtraHosts?: string[] | null } }).HostConfig;
        const runsc = placement.runtime === 'runsc';
        const expected = runsc ? placement.extraHosts ?? [] : [];
        const actual = host?.ExtraHosts ?? [];
        return (host?.Runtime === 'runsc') === runsc
            && (host?.CgroupParent || '') === (runsc ? placement.cgroupParent ?? '' : '')
            && actual.length === expected.length
            && expected.every(entry => actual.includes(entry));
    }

    protected async runSandbox(
        placement: QaapTaskSandboxPlacement, name: string, tenant: string, root: string, image: string,
        toolchain: string, token: string, homeLinks: Array<{ name: string; target: string }>, containerEnv: Record<string, string>,
    ): Promise<void> {
        const docker = placement.docker;
        const [uid, gid] = placement.user.split(':');
        const container = await docker.createContainer({
            name,
            Image: image,
            User: placement.user,
            WorkingDir: root,
            Entrypoint: [`${TOOLCHAIN_MOUNT}/${TOOLCHAIN_VERSION}/bin/node`, `${TOOLCHAIN_MOUNT}/${TOOLCHAIN_VERSION}/lib/${EXEC_SERVER_FILE}`],
            Cmd: [],
            Env: [
                ...Object.entries(containerEnv).map(([key, value]) => `${key}=${value}`),
                // The image sets NODE_ENV=production, which makes a plain `npm ci` skip devDependencies. Empty (not
                // `development`, which would break `next build`) returns the sandbox to a normal computer's default.
                ...(containerEnv.NODE_ENV === undefined ? ['NODE_ENV='] : []),
                ...Object.entries(placement.egressEnv).map(([key, value]) => `${key}=${value}`),
                `HOME=${SANDBOX_HOME}`,
                `PATH=${TOOLCHAIN_MOUNT}/${TOOLCHAIN_VERSION}/bin:${DEFAULT_PATH}`,
                `QAAP_SANDBOX_EXEC_PORT=${QAAP_SANDBOX_EXEC_PORT}`,
                `QAAP_SANDBOX_HOME_LINKS=${JSON.stringify(homeLinks)}`,
            ],
            Labels: {
                'com.qaap.managed': 'true',
                ...qaapDockerNamespaceLabels(),
                [SANDBOX_LABEL]: 'true',
                [QAAP_TASK_SANDBOX_BROKER_LABEL]: 'true',
                [WORKTREE_LABEL]: root,
                'com.qaap.tenant-login': tenant,
            },
            Healthcheck: { Test: ['NONE'] },
            // The exec token goes in on stdin (attached below), never in Env: an env var stays
            // readable in /proc/<pid>/environ of the server and of init, and in `docker inspect`.
            OpenStdin: true,
            StdinOnce: true,
            AttachStdin: true,
            HostConfig: {
                LogConfig: resolveQaapDockerLogConfig(),
                Init: true,
                CapDrop: ['ALL'],
                SecurityOpt: ['no-new-privileges:true'],
                PidsLimit: this.positiveInt('QAAP_TASK_SANDBOX_PIDS', 1024) * (placement.runtime === 'runsc' ? QAAP_RUNSC_SANDBOX_PIDS_FACTOR : 1),
                // 4g: building a large monorepo (e.g. a Theia app, whose CI runs with a 4 GiB heap) OOMs at 2g.
                Memory: this.memoryBytes(process.env.QAAP_TASK_SANDBOX_MEMORY?.trim() || '4g'),
                NanoCpus: Math.round(Number(process.env.QAAP_TASK_SANDBOX_CPUS?.trim() || '2') * 1e9) || 2e9,
                // The base image needs nothing written outside /tmp; a devcontainer image may install packages.
                ReadonlyRootfs: image === placement.image,
                Tmpfs: {
                    '/tmp': 'rw,exec,nosuid,nodev,size=2g,mode=1777',
                    [SANDBOX_HOME]: `rw,exec,nosuid,nodev,size=1g,mode=0700,uid=${uid},gid=${gid ?? uid}`,
                },
                Binds: [
                    ...placement.roots.map(entry => `${entry.source}:${entry.backendPath}:rw`),
                    `${toolchain}:${TOOLCHAIN_MOUNT}:ro`,
                ],
                NetworkMode: placement.network,
                AutoRemove: false,
                ...(placement.runtime === 'runsc' ? { Runtime: 'runsc', CgroupParent: placement.cgroupParent, ExtraHosts: [...placement.extraHosts ?? []] } : {}),
            },
        });
        if (placement.directEgressNetwork) {
            await docker.getNetwork(placement.directEgressNetwork).connect({ Container: name });
        }
        const stdin = await container.attach({ stream: true, stdin: true, hijack: true }) as NodeJS.WritableStream;
        await container.start();
        await new Promise<void>(resolve => stdin.end(`${token}\n`, () => resolve()));
        await this.waitReady(container);
    }

    protected async waitReady(container: Dockerode.Container): Promise<void> {
        const deadline = Date.now() + READY_TIMEOUT_MS;
        for (;;) {
            const logs = String(await container.logs({ stdout: true, stderr: true, tail: 50 }).catch(() => ''));
            if (logs.includes(QAAP_SANDBOX_EXEC_READY_MARKER)) {
                return;
            }
            const inspect = await container.inspect().catch(() => undefined);
            if (!inspect?.State?.Running) {
                throw new Error(`exec server exited (${inspect?.State?.ExitCode ?? '?'}): ${logs.replace(/[^\x20-\x7e\n]/g, '').trim().slice(-400)}`);
            }
            if (Date.now() > deadline) {
                throw new Error('exec server did not become ready within 30 s');
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    /**
     * The read-only `/opt/qaap-agent` toolchain volume: node and the exec server copied from the
     * tenant image once per (image, server version). A sandbox image without a compatible libc
     * cannot run it and falls back to the base image.
     */
    protected ensureToolchain(placement: Pick<QaapTaskSandboxPlacement, 'docker' | 'image'>): Promise<string> {
        const server = this.execServerSource();
        const key = `${this.dockerKey(placement.docker)}\u0000${placement.image}\u0000${crypto.createHash('sha256').update(server).digest('hex')}`;
        let job = this.toolchains.get(key);
        if (!job) {
            job = this.populateToolchain(placement, server).catch(error => {
                this.toolchains.delete(key);
                throw error;
            });
            this.toolchains.set(key, job);
        }
        return job;
    }

    protected dockerKey(docker: Dockerode): number {
        let key = this.dockerKeys.get(docker);
        if (key === undefined) {
            key = this.dockerKeys.set(docker, ++this.dockerKeyCount).get(docker)!;
        }
        return key;
    }

    /**
     * Populate every node's toolchain volume at boot. Each deploy ships a new image, hence a new
     * volume, and without this the first sandbox on each node after a deploy paid for copying node
     * out of the tenant image (8 s in production on Oct 17 2026). Failures are logged and left to
     * the first create, which retries.
     */
    protected async prewarmToolchains(): Promise<void> {
        let targets: Awaited<ReturnType<QaapDockerOrchestrator['taskSandboxToolchainPlacements']>> = [];
        try {
            targets = await this.orchestrator?.taskSandboxToolchainPlacements() ?? [];
        } catch (error) {
            console.warn(`[qaap-task-sandbox] toolchain prewarm skipped: ${(error as Error).message}`);
        }
        await Promise.all(targets.map(async target => {
            const started = Date.now();
            try {
                const volume = await this.ensureToolchain(target);
                console.info(`[qaap-task-sandbox] agent toolchain ${volume} ready on node ${target.nodeId} in ${Date.now() - started} ms (boot prewarm)`);
            } catch (error) {
                console.warn(`[qaap-task-sandbox] toolchain prewarm on node ${target.nodeId} failed: ${(error as Error).message}`);
            }
        }));
    }

    /** Removes the toolchain volumes of earlier images on every node. A failure only leaves them for the next run. */
    protected async cleanToolchains(): Promise<void> {
        const targets = await this.orchestrator?.taskSandboxToolchainPlacements().catch(() => []) ?? [];
        for (const target of targets) {
            try {
                const { removed, kept } = await this.toolchainCleaner.clean(target.docker);
                if (removed > 0) {
                    console.info(`[qaap-task-sandbox] removed ${removed} old agent toolchain volume(s) on node ${target.nodeId}, kept ${kept}`);
                }
            } catch (error) {
                console.warn(`[qaap-task-sandbox] cleaning toolchain volumes on node ${target.nodeId} failed: ${(error as Error).message}`);
            }
        }
    }

    protected async populateToolchain(placement: Pick<QaapTaskSandboxPlacement, 'docker' | 'image'>, server: string): Promise<string> {
        const started = Date.now();
        try {
            const volume = await this.populateToolchainVolume(placement, server);
            this.runtimeMetrics?.recordToolchainPopulation(true, Date.now() - started);
            return volume;
        } catch (error) {
            this.runtimeMetrics?.recordToolchainPopulation(false, Date.now() - started);
            throw error;
        }
    }

    protected async populateToolchainVolume(placement: Pick<QaapTaskSandboxPlacement, 'docker' | 'image'>, server: string): Promise<string> {
        const docker = placement.docker;
        const imageId = (await docker.getImage(placement.image).inspect()).Id;
        const hash = crypto.createHash('sha256').update(`${imageId}\u0000${server}`).digest('hex').slice(0, 12);
        const volume = qaapDockerName(`qaap-agent-toolchain-${hash}`);
        this.toolchainVolumes.add(volume);
        await docker.createVolume({
            Name: volume,
            Labels: { 'com.qaap.managed': 'true', ...qaapDockerNamespaceLabels(), [QAAP_AGENT_TOOLCHAIN_LABEL]: 'true' },
        });
        // Idempotent and crash-safe: a finished toolchain is renamed into place, never half-written.
        const script = `set -e; [ -x /out/${TOOLCHAIN_VERSION}/bin/node ] && [ -f /out/${TOOLCHAIN_VERSION}/lib/${EXEC_SERVER_FILE} ] && exit 0; `
            + 'rm -rf /out/.staging; mkdir -p /out/.staging/bin /out/.staging/lib; cp "$(command -v node)" /out/.staging/bin/node; '
            + `printf '%s' "$QAAP_EXEC_SERVER_JS" > /out/.staging/lib/${EXEC_SERVER_FILE}; chmod -R a+rX,go-w /out/.staging; `
            + `rm -rf /out/${TOOLCHAIN_VERSION}; mv /out/.staging /out/${TOOLCHAIN_VERSION}`;
        const container = await docker.createContainer({
            Image: placement.image,
            User: '0:0',
            Entrypoint: ['/bin/sh', '-c', script],
            Cmd: [],
            Env: [`QAAP_EXEC_SERVER_JS=${server}`],
            Labels: { 'com.qaap.managed': 'true', ...qaapDockerNamespaceLabels() },
            HostConfig: {
                LogConfig: resolveQaapDockerLogConfig(),
                Binds: [`${volume}:/out`],
                NetworkMode: 'none',
                CapDrop: ['ALL'],
                SecurityOpt: ['no-new-privileges:true'],
                ReadonlyRootfs: true,
                AutoRemove: false,
            },
        });
        try {
            await container.start();
            const result = await container.wait() as { StatusCode?: number };
            if (result.StatusCode !== 0) {
                const logs = String(await container.logs({ stdout: true, stderr: true, tail: 20 }).catch(() => ''));
                throw new Error(`populating the agent toolchain failed (${result.StatusCode}): ${logs.trim().slice(-300)}`);
            }
        } finally {
            await container.remove({ force: true }).catch(() => undefined);
        }
        return volume;
    }

    protected execServerSource(): string {
        return fs.readFileSync(resolveQaapPackageFile('@theia/qaap-cloud-workspace', `lib/node/${EXEC_SERVER_FILE}`, {
            directCandidate: path.join(__dirname, EXEC_SERVER_FILE),
        }), 'utf8');
    }

    /**
     * Pull a devcontainer image in the background, if policy allows it. Pulls fill the shared
     * node's disk, so they need an explicit allowlist (`QAAP_TASK_SANDBOX_PULL_ALLOWLIST`, comma
     * separated reference prefixes; empty = never pull, only use images already present) and are
     * capped per tenant: concurrent (`QAAP_TASK_SANDBOX_PULLS_PER_TENANT`, default 1) and per 24 h
     * (`QAAP_TASK_SANDBOX_PULLS_PER_DAY`, default 5). Returns why a pull was refused.
     */
    protected startBackgroundPull(docker: Dockerode, image: string, tenant: string, now = Date.now()): string | undefined {
        if (this.backgroundPulls.has(image)) {
            return undefined;
        }
        const allowlist = (process.env.QAAP_TASK_SANDBOX_PULL_ALLOWLIST ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
        if (!allowlist.some(prefix => image.startsWith(prefix))) {
            return 'not in QAAP_TASK_SANDBOX_PULL_ALLOWLIST';
        }
        const pulls = this.tenantPulls.get(tenant) ?? { active: 0, startedAt: [] };
        this.tenantPulls.set(tenant, pulls);
        while (pulls.startedAt.length && now - pulls.startedAt[0] > PULL_WINDOW_MS) {
            pulls.startedAt.shift();
        }
        if (pulls.active >= this.positiveInt('QAAP_TASK_SANDBOX_PULLS_PER_TENANT', 1)) {
            return 'this tenant already has a pull in progress';
        }
        if (pulls.startedAt.length >= this.positiveInt('QAAP_TASK_SANDBOX_PULLS_PER_DAY', 5)) {
            return 'this tenant reached its daily pull limit';
        }
        pulls.active++;
        pulls.startedAt.push(now);
        const job = new Promise<void>((resolve, reject) => {
            docker.pull(image, (error: Error | null, stream: NodeJS.ReadableStream) => {
                if (error) {
                    reject(error);
                    return;
                }
                docker.modem.followProgress(stream, (followError: Error | null) => followError ? reject(followError) : resolve());
            });
        }).then(
            () => console.info(`[qaap-task-sandbox] pulled devcontainer image ${image} for ${tenant}`),
            error => console.warn(`[qaap-task-sandbox] pulling ${image} failed: ${(error as Error).message}`),
        ).finally(() => {
            pulls.active--;
            this.backgroundPulls.delete(image);
        });
        this.backgroundPulls.set(image, job);
        return undefined;
    }

    protected async imagePresent(docker: Dockerode, image: string): Promise<boolean> {
        return docker.getImage(image).inspect().then(() => true, () => false);
    }

    protected async enforceLimit(_docker: Dockerode, tenant: string): Promise<void> {
        const max = this.positiveInt('QAAP_TASK_SANDBOX_MAX_PER_TENANT', 8);
        // Every state counts (created, stopped, paused): only archives are bounded separately.
        const count = (await this.list(tenant)).filter(sandbox => !sandbox.archived).length;
        if (count >= max) {
            throw new Error(`This tenant already has ${count} task sandboxes (limit ${max}).`);
        }
    }

    protected async inspect(docker: Dockerode, name: string): Promise<Dockerode.ContainerInspectInfo | undefined> {
        try {
            return await docker.getContainer(name).inspect();
        } catch (error) {
            if ((error as { statusCode?: number }).statusCode === 404) {
                return undefined;
            }
            throw error;
        }
    }

    protected ownedBy(inspect: Dockerode.ContainerInspectInfo, tenant: string): boolean {
        const labels = inspect.Config?.Labels ?? {};
        return labels[QAAP_TASK_SANDBOX_BROKER_LABEL] === 'true' && labels['com.qaap.tenant-login'] === tenant;
    }

    protected describe(
        name: string, root: string, token: string, image: string, placement: QaapTaskSandboxPlacement, startupMs: number, created: boolean,
        inspect: Dockerode.ContainerInspectInfo | undefined, source: QaapTaskSandboxStartSource,
    ): QaapTaskSandboxBrokerSandbox {
        const host = this.execServerHost(name, placement, inspect);
        return { name, root, host, port: QAAP_SANDBOX_EXEC_PORT, token, image, imageKind: image === placement.image ? 'base' : 'image', startupMs, created, source };
    }

    /**
     * Where the tenant backend reaches the exec server: the sandbox's address on the tenant's
     * INTERNAL network. The container name is not enough once the sandbox is also on the tenant's
     * direct-egress network: Docker DNS may answer with the egress address, and that bridge runs
     * with `enable_icc=false`, so the connection is dropped (production, Oct 17 2026: ETIMEDOUT).
     */
    protected execServerHost(name: string, placement: QaapTaskSandboxPlacement, inspect: Dockerode.ContainerInspectInfo | undefined): string {
        const address = inspect?.NetworkSettings?.Networks?.[placement.network]?.IPAddress?.trim();
        if (address) {
            return address;
        }
        if (placement.directEgressNetwork) {
            throw new Error(`Sandbox ${name} has no address on the tenant network ${placement.network}.`);
        }
        return name;
    }

    containerName(tenant: string, root: string): string {
        return qaapTaskSandboxBrokerContainerName(tenant, root);
    }

    protected positiveInt(name: string, fallback: number): number {
        const raw = Number(process.env[name]);
        return Number.isInteger(raw) && raw > 0 ? raw : fallback;
    }

    protected nonNegativeInt(name: string, fallback: number): number {
        const raw = process.env[name]?.trim();
        const value = Number(raw);
        return raw && Number.isInteger(value) && value >= 0 ? value : fallback;
    }

    protected memoryBytes(raw: string): number {
        const match = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(raw.trim());
        if (!match) {
            return 4 * 1024 ** 3;
        }
        const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[match[2].toLowerCase() as '' | 'k' | 'm' | 'g'];
        return Math.round(Number(match[1]) * unit);
    }
}
