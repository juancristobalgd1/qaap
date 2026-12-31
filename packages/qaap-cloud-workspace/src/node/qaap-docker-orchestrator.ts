// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { FileUri } from '@theia/core/lib/node';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as Dockerode from 'dockerode';
import {
    resolveQaapParallelRoot,
    resolveQaapReposRoot,
    resolveQaapWorktreesRoot,
    resolveTenantIsolationRoot,
    QAAP_USER_REPOS_SEGMENT,
    tenantSegmentKey,
    resolveQaapTenantUserRoot,
    resolveQaapTenantConfigRoot,
    resolveUserReposRoot,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    assertQaapDockerControlPlane,
    resolveQaapDockerLogConfig,
    isQaapHostedRuntime,
    resolveQaapDockerNodes,
    resolveQaapHostedTenantContainerUser,
    type QaapDockerNodeConfig,
} from './qaap-docker-control-plane';
import {
    isQaapAgentDelegationEnabled,
    QAAP_AGENT_DELEGATION_ENV,
    QAAP_AGENT_DELEGATION_MAX_CONCURRENT_ENV,
    QAAP_AGENT_DELEGATION_WAIT_CAP_ENV,
} from '../common/qaap-agent-delegation-protocol';
import {
    isQaapAgentPreviewToolsEnabled,
    QAAP_AGENT_PREVIEW_TOOLS_ENV,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { QAAP_TENANT_PUSH_OUTBOX_PATH, QAAP_TENANT_RUNTIME_API_PATH, QAAP_TENANT_SELF_REPAIR_OUTBOX_PATH, type QaapTenantBackendUpdateStatus } from '../common/qaap-cloud-api-types';
import { isQaapSandboxDirectExecEnabled, QAAP_SANDBOX_DIRECT_EXEC_ENV } from './qaap-task-sandbox-direct-exec';
import { QaapTenantBusyProbe, type QaapTenantBusyStatus } from './qaap-tenant-busy-probe';
import { computeTenantBackendUpdateStatus } from './qaap-tenant-backend-update';
import { QaapTenantRuntimeMetrics } from './qaap-tenant-runtime-metrics';
import { isQaapRunscConfigured, QAAP_RUNSC_BACKEND_READY_TIMEOUT_MS, QAAP_RUNSC_PIDS_FACTOR, QAAP_RUNSC_RUNTIME_NAME, QAAP_TENANT_AGENT_ACCESS_ENV, QAAP_TENANT_AGENT_ACCESS_GROUP, QAAP_TENANT_AGENT_GID, qaapRunscDaemonProblem, qaapTenantCgroupParent, resolveQaapTenantRuntime, type QaapDockerRuntimeInfo, type QaapTenantRuntime } from './qaap-tenant-runtime';
import { QaapTenantBackendChannel, type QaapTenantBackendHealthAnswer } from './qaap-tenant-backend-channel';
import { QaapTenantBackendContract, QAAP_TENANT_BACKEND_SPEC_LABEL, type QaapStaleImageLevel } from './qaap-tenant-backend-contract';
import { QaapTenantBackendWakeTimeline } from './qaap-tenant-backend-wake-timeline';
import { QAAP_TENANT_EGRESS_SQUID_DIR, QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';
import { canonicalQaapTenantLogin, QaapTenantRuntimeStore } from './qaap-tenant-runtime-store';
import { QaapTenantResourceOverrides } from './qaap-tenant-resource-overrides';
import { QaapTenantResourceSizing } from './qaap-tenant-resource-sizing';
import { isInQaapDockerNamespace, qaapDockerName, qaapDockerNamespaceLabels } from './qaap-docker-namespace';
import { QAAP_RPC_COMPRESSION_ENV } from './qaap-compressed-websocket-endpoint';
import { normalizeQaapAcpFlagValue, QAAP_ACP_FLAVOR_FLAGS } from './harness/acp/qaap-acp-flavor-flags';
import {
    QAAP_TENANT_AGENT_STORAGE_CACHE_DIRNAME,
    QAAP_TENANT_AGENT_STORAGE_DIRNAME,
    QAAP_TENANT_AGENT_STORAGE_ROOT_ENV,
    QaapTenantAgentStorageEnv,
} from './qaap-tenant-agent-storage-env';

const QAAP_CONTAINER_PREFIX = 'qaap-ws-';
// v3 gives same-tenant worker/backend/proxy containers ICC while keeping the bridge Internal:true.
// It also forces containers stranded on the v2 incident network to be recreated on a valid bridge.
const QAAP_TENANT_NETWORK_PREFIX = 'qaap-net-v3-';
const QAAP_TENANT_INGRESS_NETWORK_PREFIX = 'qaap-ingress-v1-';
const QAAP_TENANT_DIRECT_EGRESS_NETWORK_PREFIX = 'qaap-egress-v1-';
const QAAP_TENANT_EGRESS_PROXY_ALIAS = 'qaap-tenant-egress-proxy';
// Tenant code talks to Squid directly and Squid runs on the host kernel, so one tenant must not be able to use it to
// exhaust the host. It caches nothing (deploy/qaap-tenant-egress/squid.conf); this bounds connection buffers.
const TENANT_EGRESS_PROXY_MEMORY = 512 * 1024 ** 2;
const TENANT_EGRESS_PROXY_PIDS = 256;
const TENANT_EGRESS_PROXY_NANO_CPUS = 1e9;
/** How long the daemon's gVisor configuration is trusted before it is read again. */
const RUNSC_DAEMON_RECHECK_MS = 60_000;
/** How long a runtime migration waits for running turns (`QAAP_TENANT_RUNTIME_MIGRATION_GRACE_MS`). */
const RUNTIME_MIGRATION_GRACE_MS = 30 * 60_000;
/** Refresh checks in a row that get no answer from an overdue backend before it counts as not busy (point 1). */
const UNANSWERED_CHECKS_BEFORE_UNKNOWN = 3;
const QAAP_TENANT_EGRESS_UPLINK = 'qaap-tenant-egress-uplink';
const DEFAULT_IMAGE = process.env.QAAP_DOCKER_IMAGE?.trim() || 'node:20-bookworm';
const WORKSPACE_MOUNT = '/workspace';
const WORKTREES_MOUNT = `${WORKSPACE_MOUNT}/.qaap-worktrees`;
const PARALLEL_MOUNT = `${WORKSPACE_MOUNT}/.qaap-parallel`;
const TENANT_BACKEND_PORT = 4873;
/**
 * Entry point of a tenant backend, relative to its working directory `/app/examples/browser`. The unbundled
 * `src-gen` entry is the default: the bundled `lib/backend/main.js` breaks node-pty terminals and SCM status in
 * tenant backends (staging, Dec 13; see doc/qaap-bundled-backend.md). `QAAP_TENANT_BACKEND_ENTRY=bundle` is the
 * explicit opt-in. Recreating a backend with another entry is automatic (the command is part of `tenantBackendMatches`).
 */
function tenantBackendEntry(): string {
    return process.env.QAAP_TENANT_BACKEND_ENTRY?.trim() === 'bundle' ? 'lib/backend/main.js' : 'src-gen/backend/main.js';
}
const TENANT_BACKEND_INGRESS_RELAY_MEMORY_CAP = 256 * 1024 ** 2;
const TENANT_BACKEND_INGRESS_RELAY_CPU_CAP = 500_000_000;
const TENANT_BACKEND_INGRESS_RELAY_PIDS_CAP = 64;
/** Default tenant PidsLimit (`QAAP_TENANT_PIDS_LIMIT` overrides it); see `getTenantPidsLimit`. */
export const QAAP_TENANT_DEFAULT_PIDS_LIMIT = 1024;
const TENANT_BUILD_PREDICTION_TIMEOUT_MS = 1_500;
const TENANT_IMAGE_BUILD_CACHE_MS = 60_000;
/**
 * Interval between `/qaap/api/health` probes while a tenant backend boots. A refused probe costs a
 * loopback connect through the ingress relay, so a short interval only trims the latency between
 * "Theia listens" and "the first proxied request goes through" (half the interval on average).
 */
const TENANT_BACKEND_READY_POLL_MS = 100;
const TENANT_BACKEND_REPOS_ROOT = '/workspace/repos';
const TENANT_BACKEND_REPOS_MOUNT = `${TENANT_BACKEND_REPOS_ROOT}/users`;
const TENANT_BACKEND_WORKTREES_MOUNT = '/tmp/qaap-worktrees';
const TENANT_BACKEND_PARALLEL_MOUNT = '/tmp/qaap-parallel';
const TENANT_BACKEND_QAAP_HOME_MOUNT = '/home/theia/.qaap';
const TENANT_BACKEND_THEIA_HOME_MOUNT = '/home/theia/.theia';
const TENANT_BACKEND_LOGS_MOUNT = `${TENANT_BACKEND_THEIA_HOME_MOUNT}/logs`;
const TENANT_BACKEND_SQLITE_STORE_PATH = `${TENANT_BACKEND_QAAP_HOME_MOUNT}/tenant.sqlite`;
// Agent CLIs such as Copilot extract native addons under HOME. Keep the worker scratch space
// executable while retaining the other hardening flags; a noexec tmpfs makes those addons look
// missing even when the extracted .node file is present. The size is configurable through
// QAAP_TENANT_TMPFS_SIZE (see getTenantTmpfsOptions); tmpfs pages are charged to the container's
// memory cgroup, so it must stay well below QAAP_TENANT_MEMORY_LIMIT.
const TENANT_TMPFS_BASE_OPTIONS = 'rw,exec,nosuid,nodev';
const TENANT_TMPFS_DEFAULT_SIZE = '512m';
// Plugin session logs are disposable runtime state. Keeping them on a tmpfs prevents a
// rootless-runtime UID migration from making Theia's asynchronous old-log cleanup fail with
// EACCES on a directory that was created by an older worker namespace.
const TENANT_BACKEND_LOGS_TMPFS_OPTIONS = 'rw,exec,nosuid,nodev,size=64m';

/**
 * Environment variables that belong to the shared backend/control plane. They may be needed by
 * the parent `docker` CLI, but must never be copied into an untrusted tenant process. Tenant
 * provider/deploy credentials are intentionally not matched by a broad `SECRET`/`TOKEN` regex:
 * those are explicit tenant inputs and must reach the worker when the caller supplied them.
 */
const TENANT_WORKER_ENV_DENYLIST = new Set([
    'DOCKER_HOST',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'DOCKER_CONTEXT',
    'QAAP_DOCKER_SOCKET_SOURCE',
    'QAAP_DOCKER_SOCKET_TARGET',
    'QAAP_DOCKER_NODES',
    'QAAP_DOCKER_PUBLISH_HOST_IP',
    'QAAP_DOCKER_REMOTE_REPOS_ROOT',
    'QAAP_DOCKER_REMOTE_WORKTREES_ROOT',
    'QAAP_DOCKER_REMOTE_PARALLEL_ROOT',
    'QAAP_DOCKER_REMOTE_TENANT_CONFIG_ROOT',
    'QAAP_DOCKER_REMOTE_TENANT_EGRESS_ROOT',
    'QAAP_TENANT_EGRESS_DATA_ROOT',
    'QAAP_ALLOW_ROOTFUL_DOCKER_SOCKET_IN_PRODUCTION',
    'QAAP_TENANT_EGRESS_PROXY_IMAGE',
    'QAAP_TENANT_RUNTIME',
    'QAAP_TENANT_RUNSC_LOGINS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
    'QAAP_GITHUB_CLIENT_SECRET',
    'QAAP_VAPID_PRIVATE_KEY',
    'QAAP_VAPID_SUBJECT',
    'QAAP_SECRETS_KEYS',
    'WHOP_API_KEY',
    'WHOP_WEBHOOK_SECRET',
    'QAAP_SESSION_SECRET',
    'QAAP_COOKIE_SECRET',
    'QAAP_JWT_SECRET',
    'QAAP_DATABASE_URL',
    'QAAP_REDIS_URL',
    'QAAP_TENANT_UID_REGISTRY_PATH',
    'QAAP_SYSTEM_SKILLS_DIR',
]);

interface QaapTenantMountSet {
    readonly reposRoot: string;
    readonly worktreesRoot: string;
    readonly parallelRoot: string;
}

export interface QaapDockerEnsureResult {
    readonly containerId: string;
    readonly containerName: string;
    readonly workspaceMount: string;
    readonly hostPath: string;
}

/** One fixed tenant root a broker-mode task sandbox binds (see {@link QaapDockerOrchestrator.taskSandboxPlacement}). */
export interface QaapTaskSandboxRoot {
    readonly kind: 'repos' | 'worktrees' | 'parallel' | 'tenant-config';
    /** Path inside the tenant backend, reused verbatim inside the sandbox. */
    readonly backendPath: string;
    /** Same directory as this control plane sees it. */
    readonly hostPath: string;
    /** Same directory as the tenant's Docker node sees it (bind source). */
    readonly source: string;
}

export interface QaapTaskSandboxPlacement {
    readonly docker: Dockerode;
    readonly image: string;
    readonly user: string;
    readonly network: string;
    readonly directEgressNetwork?: string;
    readonly egressEnv: Readonly<Record<string, string>>;
    readonly roots: readonly QaapTaskSandboxRoot[];
    /** OCI runtime for the sandbox; absent means the daemon default (runc). */
    readonly runtime?: QaapTenantRuntime;
    /** Systemd slice of the tenant, for gVisor sandboxes; see qaapTenantCgroupParent. */
    readonly cgroupParent?: string;
    /** `HostConfig.ExtraHosts` the runtime needs; see tenantRunscExtraHosts. */
    readonly extraHosts?: readonly string[];
}

export interface QaapTenantBackendTarget {
    readonly containerId: string;
    readonly containerName: string;
    readonly host: string;
    readonly port: number;
    readonly tenantLogin: string;
}

export interface QaapManagedTenantContainer {
    readonly tenantLogin?: string;
    readonly kind: 'worker' | 'backend';
    readonly containerId: string;
    readonly containerName: string;
    readonly running: boolean;
    /** Frozen by the reaper (`docker pause`): processes keep their memory but get no CPU. */
    readonly paused?: boolean;
    readonly nodeId?: string;
}

const CLEAR_CACHES_TIMEOUT_SECONDS = 600;

interface QaapDockerNodeClient {
    readonly config: QaapDockerNodeConfig;
    readonly docker: Dockerode;
}

/** Options for {@link QaapDockerOrchestrator.ensureTenantBackend}. */
export interface QaapTenantBackendEnsureOptions {
    /**
     * Recreate a stale backend even while agent turns run in it (the user asked for the update). The
     * default keeps a busy stale backend and defers the recreation, so a deploy never ends a turn.
     */
    readonly interruptRunningTurns?: boolean;
    /**
     * Keep a healthy backend whose only difference is an older image, so the user who is waiting does not pay
     * for its recreation (see `keepsServingStaleImage`). Never set by "Update now" or the background refresh.
     */
    readonly keepServingStaleImage?: boolean;
}

/**
 * Result of {@link QaapDockerOrchestrator.refreshStaleTenantBackendInBackground}. `deferred` and `failed` mean the
 * stale backend was kept or left in an unknown state, so the caller must not freeze it again.
 */
export type QaapTenantBackendRefreshOutcome = 'refreshed' | 'current' | 'busy' | 'unanswered' | 'in-flight' | 'deferred' | 'failed';

/** Outcome of one background refresh of a tenant backend, with the phase timings of the attempt. */
export interface QaapTenantBackendRefreshResult {
    readonly outcome: QaapTenantBackendRefreshOutcome;
    /** The backend was frozen (`docker pause`) when the refresh started. */
    readonly wasPaused: boolean;
    /** Milliseconds per phase (`inspect`, `busy`, `ensure`, `verify`) of this attempt. */
    readonly phases: Readonly<Record<string, number>>;
    readonly error?: string;
}

/** What {@link QaapDockerOrchestrator} needs to describe a tenant backend container. */
interface QaapTenantBackendContainerContext {
    readonly ownerLogin: string;
    readonly name: string;
    readonly secret: string;
    readonly segment: string;
    readonly dockerMounts: QaapTenantMountSet;
    readonly dockerTenantDataRoot: string;
    readonly dockerTheiaHome: string;
    readonly networkMode: string;
    readonly directEgressNetwork: string | undefined;
    readonly extraHosts: readonly string[];
}

/** The image the serving tag resolves to; `id` is `undefined` when Docker cannot inspect it. */
export interface QaapTenantServingImage {
    readonly reference: string;
    readonly id: string | undefined;
}

/** The update status is asked by a person who is waiting on a button; a slower backend reports its turns as unknown. */
const UPDATE_STATUS_BUSY_TIMEOUT_MS = 2_000;

/** How long the "running container uses the serving image" answer is reused before Docker is inspected again. */
const TENANT_IMAGE_STALE_CACHE_MS = 5_000;

/** One hardened worker container per tenant when `QAAP_CLOUD_MODE=docker`. */

/** Per-harness ACP kill switches the control plane forwards to tenant backends (`qaap-acp-flavor-flags.ts`). */
const QAAP_TENANT_HARNESS_ACP_FLAGS: readonly string[] = Object.values(QAAP_ACP_FLAVOR_FLAGS);
@injectable()
export class QaapDockerOrchestrator {

    @inject(QaapTenantRuntimeMetrics) @optional()
    protected readonly runtimeMetrics: QaapTenantRuntimeMetrics | undefined;

    @inject(QaapTenantRuntimeStore) @optional()
    protected readonly runtimeStore: QaapTenantRuntimeStore | undefined;

    /** Plan-derived memory and CPU per owner; absent in harnesses, where the operator defaults apply. */
    @inject(QaapTenantResourceSizing) @optional()
    protected readonly tenantResourceSizing: QaapTenantResourceSizing | undefined;

    /** The tenants' extra egress hosts and their directory; harnesses without the binding get a private instance. */
    @inject(QaapTenantEgressAllowlist) @optional()
    protected readonly injectedEgressAllowlist: QaapTenantEgressAllowlist | undefined;
    protected fallbackEgressAllowlist: QaapTenantEgressAllowlist | undefined;

    protected get tenantEgressAllowlist(): QaapTenantEgressAllowlist {
        return this.injectedEgressAllowlist ?? (this.fallbackEgressAllowlist ??= new QaapTenantEgressAllowlist());
    }

    protected docker: Dockerode | undefined;
    /** Per-node verification is needed when a tenant pool uses more than one remote daemon. */
    protected readonly verifiedDockerNodeIds = new Set<string>();
    /** When each node last passed the gVisor checks. Bounded in time: the daemon can be reconfigured under a running control plane. */
    protected readonly verifiedRunscNodeAt = new Map<string, number>();
    /** When a tenant was first seen running under the wrong runtime, for the migration deadline. */
    protected readonly runtimeMigrationSeenAt = new Map<string, number>();
    /** Refresh checks in a row without an answer, per tenant (point 1); reset by any answer. */
    protected readonly unansweredChecks = new Map<string, number>();
    protected dockerNodeConfigs: readonly QaapDockerNodeConfig[] | undefined;
    protected readonly dockerNodeClients = new Map<string, QaapDockerNodeClient>();
    /** Canonical host-side repository roots for containers validated during this backend lifetime. */
    protected readonly tenantRoots = new Map<string, string>();
    /** All host-side roots mounted into each validated tenant worker. */
    protected readonly tenantMounts = new Map<string, QaapTenantMountSet>();
    /** Prevent two first-use requests from racing into duplicate container creation. */
    protected readonly tenantEnsurePromises = new Map<string, Promise<QaapDockerEnsureResult>>();
    /** Tenant Theia backends are separate from legacy worker containers. */
    protected readonly tenantBackendTargets = new Map<string, QaapTenantBackendTarget>();
    protected readonly tenantBackendEnsurePromises = new Map<string, Promise<QaapTenantBackendTarget>>();
    /** Underlying Docker create/validate runs, shared past a caller's timeout (see {@link shareTenantEnsureOperation}). */
    protected readonly tenantEnsureOperations = new Map<string, { readonly promise: Promise<unknown>; readonly startedAt: number }>();
    /** Internal BrowserConnectionToken values captured from each tenant backend's health response. */
    protected readonly tenantBackendConnectionTokens = new Map<string, string>();
    /** Tenants whose stale backend was kept because agent turns were running at recreation time. */
    protected readonly deferredTenantBackendRecreations = new Set<string>();
    /** Image id of each backend kept on a previous release, so its task sandboxes run the agent CLIs it was built for. */
    protected readonly keptBackendImages = new Map<string, string>();
    /** `QAAP_BUILD_SHA` each ready tenant backend reported in its health payload (see {@link predictTenantBackendBuild}). */
    protected readonly tenantBackendBuilds = new Map<string, string>();
    /** Short-lived cache of the build baked into the tenant serving image, keyed by image reference. */
    protected tenantImageBuildCache: { readonly image: string; readonly build: string | undefined; readonly at: number } | undefined;
    /** Phase timings of the backend wake each running {@link createOrValidateTenantBackend} records. */
    protected readonly tenantBackendWakeTimelines = new Map<string, QaapTenantBackendWakeTimeline>();
    /** Recent answers of {@link backendImageIsStale} per tenant, so frequent status polls do not inspect Docker each time. */
    protected readonly tenantImageStaleCache = new Map<string, { readonly stale: boolean; readonly at: number }>();
    /** The one "Update now" run per tenant; concurrent requests share it (see {@link applyTenantUpdateNow}). */
    protected readonly tenantUpdateOperations = new Map<string, Promise<boolean>>();

    isEnabled(): boolean {
        const cloudMode = (process.env.QAAP_CLOUD_MODE?.trim() || 'local').toLowerCase();
        return cloudMode === 'docker' || /^(1|true)$/i.test(process.env.QAAP_TENANT_CONTAINER_ISOLATION?.trim() ?? '');
    }

    /** True only for the complete backend-per-tenant data plane, not the worker-only mode. */
    isBackendPerTenantEnabled(): boolean {
        return /^(1|true)$/i.test(process.env.QAAP_BACKEND_PER_TENANT?.trim() ?? '');
    }

    /**
     * Ensure a full Theia backend runs inside the tenant's hardened container. The public router
     * uses the returned loopback port and never exposes the Docker socket or a tenant container
     * port directly to the browser.
     */
    async ensureTenantBackend(
        ownerLogin: string,
        tenantRootHostPath: string,
        options: QaapTenantBackendEnsureOptions = {},
    ): Promise<QaapTenantBackendTarget> {
        if (!this.isBackendPerTenantEnabled()) {
            throw new Error('Backend-per-tenant mode is not enabled. Set QAAP_BACKEND_PER_TENANT=1 only with the tenant proxy enabled.');
        }
        const tenant = ownerLogin.trim();
        if (!tenant) {
            throw new Error('A tenant backend requires an authenticated owner login.');
        }
        const key = tenant.toLowerCase();
        const interruptRunningTurns = options.interruptRunningTurns === true;
        const existing = this.tenantBackendTargets.get(key);
        if (existing && !interruptRunningTurns) {
            return existing;
        }
        const inFlight = this.tenantBackendEnsurePromises.get(key);
        if (inFlight && !interruptRunningTurns) {
            return inFlight;
        }
        const coldStartAt = Date.now();
        const wasReady = this.tenantBackendTargets.has(key);
        this.runtimeStore?.setState(ownerLogin, 'starting', {
            lastActivityAt: new Date().toISOString(),
            idleSince: undefined,
            stoppedAt: undefined,
            destroyAfter: undefined,
        });
        const operation = async (): Promise<QaapTenantBackendTarget> => {
            await this.tenantResourceSizing?.requireCloudPlan?.(tenant);
            return this.createOrValidateTenantBackend(tenant, tenantRootHostPath, {
                interruptRunningTurns,
                ...(!interruptRunningTurns && QaapTenantBackendContract.isKeepServingEnabled() ? { keepServingStaleImage: true } : {}),
            });
        };
        const promise = this.boundTenantEnsure(
            interruptRunningTurns
                ? this.runTenantBackendEnsureAfterCurrent(key, operation)
                : this.shareTenantEnsureOperation(`backend:${key}`, operation),
            `backend for ${tenant}`,
        );
        this.tenantBackendEnsurePromises.set(key, promise);
        try {
            let target: QaapTenantBackendTarget;
            try {
                target = await promise;
            } catch (error) {
                this.reportTenantBackendWake(tenant, Date.now() - coldStartAt, false, error);
                throw error;
            }
            if (!wasReady) {
                this.runtimeMetrics?.recordColdStart(Date.now() - coldStartAt);
            }
            this.reportTenantBackendWake(tenant, Date.now() - coldStartAt, true);
            this.runtimeStore?.setState(ownerLogin, 'active', {
                backendContainerId: target.containerId,
                lastActivityAt: new Date().toISOString(),
                idleSince: undefined,
                stoppedAt: undefined,
                destroyAfter: undefined,
                lastError: undefined,
            });
            this.tenantBackendTargets.set(key, target);
            return target;
        } finally {
            if (this.tenantBackendEnsurePromises.get(key) === promise) {
                this.tenantBackendEnsurePromises.delete(key);
            }
        }
    }

    /**
     * Logs one line per tenant backend wake (`[qaap-tenant] backend wake <login> <total>ms ...`) and
     * feeds the wake latency percentiles of `/qaap/api/cloud/runtime/metrics`. Only uncached ensures
     * reach this, so requests to an already-awake tenant never log here.
     */
    protected reportTenantBackendWake(tenant: string, totalMs: number, ok: boolean, error?: unknown): void {
        const key = tenant.toLowerCase();
        const timeline = this.tenantBackendWakeTimelines.get(key);
        // A caller that timed out leaves the still-running Docker operation (and its timeline) to the
        // retry that joins it; only a settled operation drops it.
        if (ok || !this.tenantEnsureOperations.has(`backend:${key}`)) {
            this.tenantBackendWakeTimelines.delete(key);
        }
        const sample = (timeline ?? new QaapTenantBackendWakeTimeline()).sample(totalMs, ok);
        this.runtimeMetrics?.recordBackendWake(sample);
        const line = QaapTenantBackendWakeTimeline.formatLogLine(tenant, sample, error);
        if (ok) {
            console.info(line);
        } else {
            console.warn(line);
        }
    }

    /**
     * Forget a cached tenant backend target (e.g. after the proxy could not connect to it), so the
     * next request re-runs {@link ensureTenantBackend} instead of reusing a dead loopback port.
     */
    invalidateTenantBackendTarget(ownerLogin: string | undefined, target?: QaapTenantBackendTarget): void {
        const tenant = ownerLogin?.trim().toLowerCase();
        if (!tenant) {
            return;
        }
        const cached = this.tenantBackendTargets.get(tenant);
        if (!cached || (target && cached !== target)) {
            return;
        }
        this.tenantBackendTargets.delete(tenant);
        this.tenantBackendConnectionTokens.delete(tenant);
        this.tenantBackendBuilds.delete(tenant);
    }

    /**
     * Stop waiting for a Docker ensure that never settles (hung daemon, stuck pull). The deduped
     * in-flight promise is the bounded one, so the caller's `finally` evicts it; the next request
     * rejoins the still-running Docker operation ({@link shareTenantEnsureOperation}), which is not cancelled.
     */
    protected boundTenantEnsure<T>(operation: Promise<T>, label: string): Promise<T> {
        const timeoutMs = this.resolveTenantEnsureTimeoutMs();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new Error(`Timed out after ${timeoutMs}ms while ensuring tenant ${label}.`)),
                timeoutMs,
            );
            timer.unref?.();
        });
        return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
    }

    protected resolveTenantEnsureTimeoutMs(): number {
        const configured = Number.parseInt(process.env.QAAP_TENANT_ENSURE_TIMEOUT_MS?.trim() ?? '', 10);
        return Number.isInteger(configured) && configured > 0 ? configured : 180_000;
    }

    /**
     * A caller that timed out only stops waiting: the Docker create/validate keeps running. A retry joins that
     * run instead of racing a second create on the same container name. A run older than twice the ensure
     * timeout counts as hung (dead daemon) and no longer blocks a fresh attempt.
     */
    protected shareTenantEnsureOperation<T>(key: string, start: () => Promise<T>): Promise<T> {
        const running = this.tenantEnsureOperations.get(key);
        if (running && Date.now() - running.startedAt < 2 * this.resolveTenantEnsureTimeoutMs()) {
            return running.promise as Promise<T>;
        }
        const entry = { promise: start(), startedAt: Date.now() };
        this.tenantEnsureOperations.set(key, entry);
        const forget = (): void => {
            if (this.tenantEnsureOperations.get(key) === entry) {
                this.tenantEnsureOperations.delete(key);
            }
        };
        entry.promise.then(forget, forget);
        return entry.promise;
    }

    getTenantBackendTarget(ownerLogin: string | undefined): QaapTenantBackendTarget | undefined {
        const tenant = ownerLogin?.trim().toLowerCase();
        return tenant ? this.tenantBackendTargets.get(tenant) : undefined;
    }

    /**
     * Start (or join) the tenant backend ensure without waiting for it. The proxy calls this for
     * every static frontend request it serves from the control plane, so the backend warms while the
     * browser downloads the bundle; the cached target / in-flight dedup keeps repeats cheap.
     */
    warmTenantBackend(ownerLogin: string, tenantRootHostPath: string): void {
        void this.ensureTenantBackend(ownerLogin, tenantRootHostPath).catch(error => {
            console.warn(`[qaap-docker] Background warm-up of the tenant backend for ${ownerLogin} failed:`,
                error instanceof Error ? error.message : String(error));
        });
    }

    /**
     * What the user is told about the build of their running backend: the single source of "an update is
     * pending" (`GET /qaap/api/cloud/runtime/status`). Pending when a recreation was deferred for running
     * turns, the known builds differ, or the running container does not use the serving image. While an
     * update is pending it also reports the agent turns running now, for the confirmation before "Update now".
     */
    async getTenantBackendUpdateStatus(ownerLogin: string): Promise<QaapTenantBackendUpdateStatus> {
        const tenant = ownerLogin.trim().toLowerCase();
        const deferred = !!tenant && this.deferredTenantBackendRecreations.has(tenant);
        const imageStale = !!tenant && !deferred && this.isBackendPerTenantEnabled() && await this.backendImageIsStale(ownerLogin);
        const status = computeTenantBackendUpdateStatus({
            backendBuild: tenant ? this.tenantBackendBuilds.get(tenant) : undefined,
            controlPlaneBuild: process.env.QAAP_BUILD_SHA,
            deferred,
            imageStale,
        });
        if (!status.updatePending) {
            return status;
        }
        return {
            ...status,
            ...await this.tenantRunningTasks(ownerLogin),
            ...(QaapTenantBackendContract.isKeepServingEnabled() ? { reloadKeepsBuild: true as const } : {}),
        };
    }

    /**
     * "Update now": recreate the tenant backend on the serving image even while agent turns run in it,
     * because the user asked for it. Resolves `false` when nothing is stale (no-op). Concurrent calls
     * for one tenant share a single run, so the backend is recreated once.
     */
    async applyTenantUpdateNow(ownerLogin: string): Promise<boolean> {
        const tenant = ownerLogin.trim().toLowerCase();
        if (!this.isBackendPerTenantEnabled() || !tenant) {
            return false;
        }
        const running = this.tenantUpdateOperations.get(tenant);
        if (running) {
            return running;
        }
        const operation: Promise<boolean> = this.boundTenantEnsure(this.applyTenantUpdate(ownerLogin.trim(), tenant), `update for ${tenant}`)
            .finally(() => {
                // The next status read must see the recreated container, not the cached stale answer.
                this.tenantImageStaleCache.delete(tenant);
                if (this.tenantUpdateOperations.get(tenant) === operation) {
                    this.tenantUpdateOperations.delete(tenant);
                }
            });
        this.tenantUpdateOperations.set(tenant, operation);
        return operation;
    }

    protected async applyTenantUpdate(ownerLogin: string, tenant: string): Promise<boolean> {
        if (!(await this.tenantUpdateAvailable(ownerLogin))) {
            return false;
        }
        // Forget the deferral and the cached target so the forced ensure is the one that decides.
        this.deferredTenantBackendRecreations.delete(tenant);
        this.invalidateTenantBackendTarget(ownerLogin);
        await this.ensureTenantBackend(ownerLogin, this.tenantRootForLogin(ownerLogin), { interruptRunningTurns: true });
        return true;
    }

    /** True when a recreation is deferred, or the running container does not use the serving image. */
    protected async tenantUpdateAvailable(ownerLogin: string): Promise<boolean> {
        return this.deferredTenantBackendRecreations.has(ownerLogin.trim().toLowerCase())
            || await this.backendImageIsStale(ownerLogin);
    }

    /**
     * Whether the tenant's running container was created from another image than the serving one. Inspects
     * Docker (so it is right after a control-plane restart) and reuses the answer for a few seconds.
     * No backend container yet, or Docker unreachable: nothing running is stale.
     */
    protected async backendImageIsStale(ownerLogin: string): Promise<boolean> {
        const tenant = ownerLogin.trim().toLowerCase();
        const cached = this.tenantImageStaleCache.get(tenant);
        if (cached && Date.now() - cached.at < TENANT_IMAGE_STALE_CACHE_MS) {
            return cached.stale;
        }
        let stale = false;
        try {
            const docker = await this.getDocker(ownerLogin);
            const inspect = await docker.getContainer(this.backendContainerNameForTenant(ownerLogin)).inspect();
            stale = this.isManagedTenantBackendFor(inspect, ownerLogin) && !(await this.runsCurrentTenantImage(docker, inspect));
        } catch {
            stale = false;
        }
        this.tenantImageStaleCache.set(tenant, { stale, at: Date.now() });
        return stale;
    }

    /**
     * Whether the managed backend of a tenant runs an image other than the serving one. `undefined` when there is
     * no managed backend or Docker cannot answer, so the caller leaves the tenant alone.
     */
    async isTenantBackendImageStale(ownerLogin: string): Promise<boolean | undefined> {
        try {
            const docker = await this.getDocker(ownerLogin);
            const inspect = await docker.getContainer(this.backendContainerNameForTenant(ownerLogin)).inspect();
            if (!this.isManagedTenantBackendFor(inspect, ownerLogin)) {
                return undefined;
            }
            return !(await this.runsCurrentTenantImage(docker, inspect));
        } catch {
            return undefined;
        }
    }

    /** The serving image reference and its id, for the refresher's logs and per-image backoff. Never throws. */
    async describeTenantServingImage(): Promise<QaapTenantServingImage> {
        let reference = 'unknown';
        try {
            reference = this.getTenantImage();
            const docker = await this.getDocker();
            return { reference, id: (await docker.getImage(reference).inspect()).Id };
        } catch {
            return { reference, id: undefined };
        }
    }

    /**
     * Recreate a stale managed backend on the serving image without a user waiting for it (the reaper's
     * `QaapTenantBackendImageRefresher`). Never interrupts a turn: a busy backend is left as it is and reported as
     * `busy`, and a recreation that Docker defers because a turn started meanwhile is reported as `deferred`.
     *
     * Unlike {@link ensureTenantBackend} it changes no runtime state, caches no target and records no wake. It
     * registers its ensure in {@link tenantBackendEnsurePromises}, so a user who arrives meanwhile joins it,
     * and {@link pauseTenantBackend} is refused while it runs. The caller decides whether to freeze the backend
     * again, and must not do so after `deferred` or `failed`.
     */
    async refreshStaleTenantBackendInBackground(ownerLogin: string): Promise<QaapTenantBackendRefreshResult> {
        const tenant = ownerLogin.trim();
        const key = tenant.toLowerCase();
        const phases: Record<string, number> = {};
        if (!tenant || !this.isBackendPerTenantEnabled()) {
            return { outcome: 'failed', wasPaused: false, phases, error: 'Backend-per-tenant mode is not enabled or the owner login is empty.' };
        }
        if (this.isTenantBackendEnsureInFlight(key)) {
            return { outcome: 'in-flight', wasPaused: false, phases };
        }
        let wasPaused = false;
        let mark = Date.now();
        const lap = (phase: string): void => {
            const now = Date.now();
            phases[phase] = now - mark;
            mark = now;
        };
        try {
            const docker = await this.getDocker(tenant);
            const name = this.backendContainerNameForTenant(tenant);
            const container = docker.getContainer(name);
            let inspect: Dockerode.ContainerInspectInfo;
            try {
                inspect = await container.inspect();
            } catch (error) {
                if (this.isDockerNotFound(error)) {
                    return { outcome: 'current', wasPaused, phases };
                }
                throw error;
            }
            if (!this.isManagedTenantBackendFor(inspect, tenant)) {
                throw new Error(`Refusing to refresh ${name}: it is not the managed backend of ${tenant}.`);
            }
            wasPaused = inspect.State.Paused === true;
            lap('inspect');
            if (await this.runsCurrentTenantImage(docker, inspect)) {
                return { outcome: 'current', wasPaused, phases };
            }
            if (!wasPaused && !inspect.State.Running) {
                // A stopped backend is never started by a background refresh: nobody asked for it.
                return { outcome: 'current', wasPaused, phases };
            }
            // Point 1 of the keep-serving review: past the keep limit a backend is held by running turns and open downloads
            // only up to the absolute cap, and by an unanswering /busy only for three checks in a row; an unattended loop
            // (waiting for CI) holds it only while it is not overdue. Past the cap nothing holds it, and the turns are cut.
            const level = this.staleImageLevelOf(tenant);
            if (!wasPaused) {
                // A frozen backend cannot answer and cannot run a turn, so it is not probed.
                const status = await this.probeTenantBackendBusy(tenant).catch(() => undefined);
                lap('busy');
                if (level === 'capped') {
                    if (status?.busy) {
                        console.warn(`[qaap-docker] Replacing tenant backend ${tenant}: it served an older image past the absolute cap; `
                            + `cutting ${status.runningTasks} agent turn(s).`);
                    }
                } else if (!status) {
                    if (level === 'none' || this.countUnansweredCheck(key) <= UNANSWERED_CHECKS_BEFORE_UNKNOWN) {
                        return { outcome: 'unanswered', wasPaused, phases };
                    }
                    console.warn(`[qaap-docker] Tenant backend ${tenant} did not answer ${UNANSWERED_CHECKS_BEFORE_UNKNOWN + 1} checks: `
                        + 'counted as not busy while it serves an older image.');
                } else {
                    this.unansweredChecks.delete(key);
                    if (status.busy || (status.unattended && level === 'none')) {
                        return { outcome: 'busy', wasPaused, phases };
                    }
                }
            }
            // Re-checked synchronously before registering: a user visit may have started an ensure while we probed.
            if (this.isTenantBackendEnsureInFlight(key)) {
                return { outcome: 'in-flight', wasPaused, phases };
            }
            // The cached target points at the container about to be removed; forget it, as "Update now" does.
            this.invalidateTenantBackendTarget(tenant);
            // Past the absolute cap the turns are cut on purpose (point 1); before it, the recreation still defers to them.
            const operation = (): Promise<QaapTenantBackendTarget> => this.createOrValidateTenantBackend(
                tenant, this.tenantRootForLogin(tenant), { interruptRunningTurns: level === 'capped' },
            );
            const promise = this.boundTenantEnsure(this.shareTenantEnsureOperation(`backend:${key}`, operation), `backend refresh for ${tenant}`);
            this.tenantBackendEnsurePromises.set(key, promise);
            try {
                await promise;
            } finally {
                if (this.tenantBackendEnsurePromises.get(key) === promise) {
                    this.tenantBackendEnsurePromises.delete(key);
                }
            }
            lap('ensure');
            const after = await docker.getContainer(name).inspect();
            lap('verify');
            if (!(await this.runsCurrentTenantImage(docker, after))) {
                // Only a recreation deferred for running turns is expected here; anything else is a failure.
                if (this.deferredTenantBackendRecreations.has(key)) {
                    return { outcome: 'deferred', wasPaused, phases };
                }
                return { outcome: 'failed', wasPaused, phases, error: `${name} still runs a stale image after the recreation.` };
            }
            this.tenantImageStaleCache.delete(key);
            this.deferredTenantBackendRecreations.delete(key);
            return { outcome: 'refreshed', wasPaused, phases };
        } catch (error) {
            return {
                outcome: 'failed',
                wasPaused,
                phases,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    /** True while a wake, a recreation or an "Update now" run holds this tenant's backend. */
    protected isTenantBackendEnsureInFlight(key: string): boolean {
        return this.tenantBackendEnsurePromises.has(key)
            || this.tenantUpdateOperations.has(key)
            || this.tenantEnsureOperations.has(`backend:${key}`);
    }

    /** Turns running in the backend. When a running backend does not say, they are unknown, which is not zero. */
    protected async tenantRunningTasks(ownerLogin: string): Promise<Pick<QaapTenantBackendUpdateStatus, 'runningTasks' | 'runningTasksUnknown'>> {
        // Not gated by the switch (point 5): a backend that does not answer is unknown, and the user is asked.
        try {
            const status = await this.probeTenantBackendBusy(ownerLogin, UPDATE_STATUS_BUSY_TIMEOUT_MS);
            if (status) {
                return { runningTasks: status.runningTasks };
            }
            const { State } = await (await this.getDocker(ownerLogin)).getContainer(this.backendContainerNameForTenant(ownerLogin)).inspect();
            if (!State.Running || State.Paused) {
                return { runningTasks: 0 };
            }
        } catch (error) {
            if (this.isDockerNotFound(error)) {
                return { runningTasks: 0 };
            }
        }
        return { runningTasks: 0, runningTasksUnknown: true };
    }

    /**
     * Runs `start` under the tenant's `backend:<key>` ensure key after the operation already running for
     * it has settled, so a forced recreation never races a create/validate that is still in progress.
     */
    protected runTenantBackendEnsureAfterCurrent<T>(key: string, start: () => Promise<T>): Promise<T> {
        const current = this.tenantEnsureOperations.get(`backend:${key}`)?.promise;
        if (!current) {
            return this.shareTenantEnsureOperation(`backend:${key}`, start);
        }
        return current.then(() => undefined, () => undefined)
            .then(() => this.shareTenantEnsureOperation(`backend:${key}`, start));
    }

    /**
     * Best-effort guess of the `QAAP_BUILD_SHA` the tenant's backend will serve once ensured, bounded
     * by {@link getTenantBuildPredictionTimeoutMs}. `undefined` means "unknown": the caller must then
     * treat the tenant as running a different frontend build than the control plane.
     */
    async predictTenantBackendBuild(ownerLogin: string): Promise<string | undefined> {
        const tenant = ownerLogin.trim().toLowerCase();
        // A deferred recreation keeps a stale backend serving until its agent turns finish.
        if (!tenant || this.deferredTenantBackendRecreations.has(tenant)) {
            return undefined;
        }
        if (this.tenantBackendTargets.has(tenant)) {
            return this.tenantBackendBuilds.get(tenant);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), this.getTenantBuildPredictionTimeoutMs());
            timer.unref?.();
        });
        try {
            return await Promise.race([this.inspectTenantBackendBuild(ownerLogin).catch(() => undefined), timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * A running backend keeps the build it was created with (a stale one may even be kept by a
     * deferred recreation); a stopped or missing one is (re)started from the current serving image.
     */
    protected async inspectTenantBackendBuild(ownerLogin: string): Promise<string | undefined> {
        const docker = await this.getDocker(ownerLogin);
        try {
            const inspect = await docker.getContainer(this.backendContainerNameForTenant(ownerLogin)).inspect();
            if (!this.isManagedTenantBackendFor(inspect, ownerLogin)) {
                return undefined;
            }
            if (inspect.State.Running) {
                return this.buildFromEnv(inspect.Config?.Env);
            }
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                return undefined;
            }
        }
        return this.tenantImageBuild(docker);
    }

    protected getTenantBuildPredictionTimeoutMs(): number {
        return TENANT_BUILD_PREDICTION_TIMEOUT_MS;
    }

    protected async tenantImageBuild(docker: Dockerode): Promise<string | undefined> {
        const image = this.getTenantImage();
        const cached = this.tenantImageBuildCache;
        if (cached && cached.image === image && Date.now() - cached.at < TENANT_IMAGE_BUILD_CACHE_MS) {
            return cached.build;
        }
        const inspect = await docker.getImage(image).inspect();
        const build = this.buildFromEnv(inspect.Config?.Env);
        this.tenantImageBuildCache = { image, build, at: Date.now() };
        return build;
    }

    protected buildFromEnv(env: readonly string[] | undefined): string | undefined {
        const entry = env?.find(item => item.startsWith('QAAP_BUILD_SHA='));
        const build = entry?.slice('QAAP_BUILD_SHA='.length).trim();
        return build ? build : undefined;
    }

    /**
     * Refresh readiness for a cached backend when a WebSocket is about to be proxied. This keeps
     * the internal Theia connection token available after a backend restart without exposing the
     * tenant backend directly to the browser.
     */
    async ensureTenantBackendReady(ownerLogin: string): Promise<QaapTenantBackendTarget> {
        const target = this.getTenantBackendTarget(ownerLogin);
        if (!target) {
            throw new Error(`No tenant backend is registered for ${ownerLogin}.`);
        }
        if (!this.getTenantBackendConnectionToken(ownerLogin)) {
            await this.waitForTenantBackendReady(target);
        }
        return target;
    }

    /**
     * Freeze an idle tenant backend with `docker pause` instead of stopping it: its warm Theia process
     * keeps its memory but gets no CPU, and the next {@link ensureTenantBackend} resumes it in well
     * under a second instead of paying a full backend boot. Returns false (and leaves the backend
     * running) when a wake is in flight, because that wake could otherwise wait on a frozen backend.
     */
    async pauseTenantBackend(ownerLogin: string): Promise<boolean> {
        const tenant = ownerLogin.trim().toLowerCase();
        if (!tenant || this.tenantBackendEnsurePromises.has(tenant)) {
            return false;
        }
        const docker = await this.getDocker(ownerLogin);
        const name = this.backendContainerNameForTenant(ownerLogin);
        const container = docker.getContainer(name);
        const inspect = await container.inspect();
        if (!this.isManagedTenantBackendFor(inspect, ownerLogin)) {
            throw new Error(`Refusing to pause ${name}: it is not the managed backend of ${ownerLogin}.`);
        }
        if (!inspect.State.Running || inspect.State.Paused) {
            return inspect.State.Paused === true;
        }
        await container.pause();
        if (this.tenantBackendEnsurePromises.has(tenant)) {
            // A request raced the pause and started a wake against the running backend: thaw it.
            await container.unpause();
            return false;
        }
        this.tenantBackendTargets.delete(tenant);
        this.tenantBackendConnectionTokens.delete(tenant);
        this.tenantBackendBuilds.delete(tenant);
        return true;
    }

    /** Thaw a paused container so it can be stopped normally; missing or running ones are left alone. */
    protected async unpauseIfPaused(container: Dockerode.Container): Promise<void> {
        try {
            if ((await container.inspect()).State.Paused) {
                await container.unpause();
            }
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }
    }

    async stopTenantBackend(ownerLogin: string | undefined): Promise<void> {
        const tenant = ownerLogin?.trim().toLowerCase();
        if (!tenant) {
            return;
        }
        const names = [this.backendIngressRelayNameForTenant(ownerLogin), this.backendContainerNameForTenant(ownerLogin)];
        const nodes = await this.verifiedDockerNodesForTenant(ownerLogin);
        try {
            for (const name of names) {
                for (const node of nodes) {
                    try {
                        await this.unpauseIfPaused(node.docker.getContainer(name));
                        await node.docker.getContainer(name).stop({ t: 10 });
                        break;
                    } catch (error) {
                        if (this.isDockerAlreadyStopped(error)) {
                            break;
                        }
                        if (this.isDockerNotFound(error)) {
                            continue;
                        }
                        throw error;
                    }
                }
            }
        } finally {
            this.tenantBackendTargets.delete(tenant);
            this.tenantBackendConnectionTokens.delete(tenant);
            this.tenantBackendBuilds.delete(tenant);
        }
    }

    getTenantBackendConnectionToken(ownerLogin: string | undefined): string | undefined {
        const tenant = ownerLogin?.trim().toLowerCase();
        return tenant ? this.tenantBackendConnectionTokens.get(tenant) : undefined;
    }

    /** Canonical host root used to recreate a tenant runtime after a cold start. */
    tenantRootForLogin(ownerLogin: string): string {
        return this.normalizeHostPath(resolveUserReposRoot(resolveQaapReposRoot(), ownerLogin));
    }

    /**
     * `MemTotal` of the Docker daemon, in bytes, when every tenant runs on one daemon reached over a local socket.
     * `undefined` for remote or multiple nodes: their memory cannot be read from this process.
     */
    async localDockerMemoryTotal(): Promise<number | undefined> {
        const nodes = this.getDockerNodeClients();
        const host = nodes[0]?.config.dockerHost ?? '';
        if (nodes.length !== 1 || (host && !host.startsWith('unix:') && !host.startsWith('/'))) {
            return undefined;
        }
        const total = (await nodes[0].docker.info() as { MemTotal?: number }).MemTotal;
        return typeof total === 'number' && total > 0 ? total : undefined;
    }

    /** Discover only Qaap-managed tenant containers; discovery survives backend restarts. */
    async listManagedTenantContainers(): Promise<QaapManagedTenantContainer[]> {
        assertQaapDockerControlPlane(process.env);
        const nodes = this.getDockerNodeClients();
        if (isQaapHostedRuntime(process.env)) {
            await Promise.all(nodes.map(node => this.verifyDockerNode(node)));
        }
        const discovered = await Promise.all(nodes.map(async node => {
            const containers = await node.docker.listContainers({
                all: true,
                filters: { label: ['com.qaap.managed=true'] },
            });
            return containers.flatMap(container => {
                const labels = container.Labels ?? {};
                if (!isInQaapDockerNamespace(labels)) {
                    // Another control plane (staging next to production) owns it: never adopt or reap it.
                    return [];
                }
                const tenantLogin = labels['com.qaap.tenant-login']?.trim().toLowerCase();
                const kind = labels['com.qaap.tenant-backend'] === 'true'
                    ? 'backend'
                    : labels['com.qaap.tenant-container'] === 'true' ? 'worker' : undefined;
                if (!kind) {
                    return [];
                }
                return [{
                    ...(tenantLogin ? { tenantLogin } : {}),
                    kind,
                    containerId: container.Id,
                    containerName: (container.Names?.[0] ?? '').replace(/^\//, ''),
                    running: container.State === 'running',
                    paused: container.State === 'paused',
                    nodeId: node.config.id,
                } satisfies QaapManagedTenantContainer];
            });
        }));
        return discovered.flat();
    }

    async stopTenantRuntime(ownerLogin: string): Promise<void> {
        const stops: Array<Promise<void>> = [this.stopTenantContainer(ownerLogin)];
        if (this.isBackendPerTenantEnabled()) {
            stops.push(this.stopTenantBackend(ownerLogin));
        }
        await Promise.all(stops);
    }

    /**
     * Empties the download caches of the owner's agents (`.qaap-agent-storage/cache`), and nothing else. The agent's
     * uid owns those files and this process cannot remove them, so a short-lived container does. The owner chose the
     * names below their data directory, a link included: with that directory as the only mount, no network and a
     * read-only system, following one leads nowhere else.
     */
    async clearTenantCaches(ownerLogin: string): Promise<void> {
        const docker = await this.getDocker(ownerLogin);
        const source = this.dockerMountSource(this.normalizeHostPath(resolveQaapTenantUserRoot(ownerLogin)), 'tenant-config');
        const caches = `/tenant/${QAAP_TENANT_AGENT_STORAGE_DIRNAME}/${QAAP_TENANT_AGENT_STORAGE_CACHE_DIRNAME}`;
        const container = await docker.createContainer({
            Image: this.getTenantImage(),
            User: '0:0',
            WorkingDir: '/',
            Entrypoint: ['timeout', String(CLEAR_CACHES_TIMEOUT_SECONDS), 'find', '-P', caches, '-xdev', '-mindepth', '1', '-delete'],
            Cmd: [],
            Labels: { 'com.qaap.managed': 'true', ...qaapDockerNamespaceLabels() },
            HostConfig: {
                LogConfig: resolveQaapDockerLogConfig(),
                Mounts: [{ Type: 'bind', Source: source, Target: '/tenant' }],
                NetworkMode: 'none',
                CapDrop: ['ALL'],
                CapAdd: ['DAC_OVERRIDE', 'FOWNER'],
                SecurityOpt: ['no-new-privileges:true'],
                ReadonlyRootfs: true,
                AutoRemove: false,
            },
        });
        try {
            await container.start();
            const result = await container.wait() as { StatusCode?: number };
            if (result.StatusCode !== 0) {
                const logs = String(await container.logs({ stdout: true, stderr: true, tail: 5 }).catch(() => ''));
                throw new Error(`emptying the caches failed (${result.StatusCode}): ${logs.trim().slice(-300)}`);
            }
        } finally {
            await container.remove({ force: true }).catch(() => undefined);
        }
    }

    /** Remove only the ephemeral containers and their dedicated network, never tenant bind mounts. */
    async destroyTenantRuntime(ownerLogin: string): Promise<void> {
        const nodes = await this.verifiedDockerNodesForTenant(ownerLogin);
        const names = [this.containerNameForTenant(ownerLogin)];
        if (this.isBackendPerTenantEnabled()) {
            names.push(this.backendIngressRelayNameForTenant(ownerLogin), this.backendContainerNameForTenant(ownerLogin));
        }
        for (const name of names) {
            for (const node of nodes) {
                try {
                    await node.docker.getContainer(name).remove({ force: true, v: false });
                    break;
                } catch (error) {
                    if (!this.isDockerNotFound(error)) {
                        throw error;
                    }
                }
            }
        }
        this.tenantRoots.delete(this.containerNameForTenant(ownerLogin));
        this.tenantMounts.delete(this.containerNameForTenant(ownerLogin));
        const tenant = ownerLogin.trim().toLowerCase();
        this.tenantBackendTargets.delete(tenant);
        this.tenantBackendConnectionTokens.delete(tenant);
        this.tenantBackendBuilds.delete(tenant);
        const networkMode = this.getTenantNetworkMode(ownerLogin);
        const networks = networkMode === 'none'
            ? []
            : [
                networkMode,
                this.tenantDirectEgressNetworkNameFor(ownerLogin),
                ...(this.isBackendPerTenantEnabled() ? [this.backendIngressNetworkNameForTenant(ownerLogin)] : []),
            ];
        for (const networkName of networks) {
            for (const node of nodes) {
                try {
                    const network = node.docker.getNetwork(networkName);
                    const inspect = await network.inspect() as { Labels?: Record<string, string> };
                    if (inspect.Labels?.['com.qaap.tenant-network'] === 'true'
                        || inspect.Labels?.['com.qaap.tenant-ingress-network'] === 'true'
                        || inspect.Labels?.['com.qaap.tenant-egress-network'] === 'true') {
                        await network.remove();
                    }
                    break;
                } catch (error) {
                    if (!this.isDockerNotFound(error)) {
                        console.warn(`[qaap-runtime] could not remove tenant network ${networkName} on ${node.config.id}: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            }
        }
    }

    /** The proxy and the tenant container must use the same tenant-scoped assertion secret. */
    getTenantBackendAssertionSecret(ownerLogin: string): string {
        return this.tenantBackendSecret(ownerLogin);
    }

    /** Tenant backends this control plane currently routes to (the task-sandbox broker links to each). */
    listTenantBackendTargets(): QaapTenantBackendTarget[] {
        return [...this.tenantBackendTargets.values()];
    }

    /**
     * Broker-mode task sandboxes of this namespace on every Docker node. The broker seeds its
     * orphan reaping from this after a restart, when its in-memory state is gone.
     */
    async listTaskSandboxContainers(): Promise<Array<{ readonly tenantLogin: string; readonly name: string; readonly running: boolean }>> {
        const found = await Promise.all(this.getDockerNodeClients().map(async node => {
            const containers = await node.docker.listContainers({
                all: true,
                filters: { label: ['com.qaap.managed=true', 'com.qaap.task-sandbox.broker=true'] },
            }).catch(() => []);
            return containers.flatMap(container => {
                const labels = container.Labels ?? {};
                const tenantLogin = labels['com.qaap.tenant-login']?.trim().toLowerCase();
                return isInQaapDockerNamespace(labels) && tenantLogin
                    ? [{ tenantLogin, name: (container.Names?.[0] ?? '').replace(/^\//, ''), running: container.State === 'running' }]
                    : [];
            });
        }));
        return found.flat();
    }

    /**
     * Where a broker-mode task sandbox of `ownerLogin` runs (doc/qaap-task-sandbox.md): the tenant
     * backend's Docker node, image, internal network and egress, and the tenant's FIXED roots with
     * their Docker mount sources translated for that node and their destinations at the paths the
     * tenant backend sees. Only these control-plane-chosen roots are ever bound: a tenant-chosen
     * sub-path could be swapped for a symlink between validation and the daemon's mount.
     */
    /**
     * @param options `forCreate` prepares what a new sandbox needs. Listing and removing sandboxes must not depend on
     * Squid or on the gVisor checks: a failure there must never keep an orphaned sandbox running.
     */
    async taskSandboxPlacement(ownerLogin: string, options: { readonly forCreate?: boolean } = {}): Promise<QaapTaskSandboxPlacement> {
        const tenant = ownerLogin.trim().toLowerCase();
        if (!tenant) {
            throw new Error('A task sandbox needs a tenant login.');
        }
        const segment = tenantSegmentKey(ownerLogin);
        const mounts = this.tenantMountsForRoot(this.tenantRootForLogin(ownerLogin));
        const tenantDataRoot = this.normalizeHostPath(resolveQaapTenantUserRoot(ownerLogin));
        const networkMode = this.getTenantNetworkMode(ownerLogin);
        if (networkMode === 'none') {
            throw new Error('Task sandboxes need the isolated tenant bridge to reach their exec server.');
        }
        const { docker, prefetchedInfo } = await this.getDockerWithInfo(ownerLogin);
        if (options.forCreate && this.getTenantRuntime(ownerLogin) === 'runsc') {
            await this.assertRunscAvailable(ownerLogin, prefetchedInfo);
            // A sandbox needs Squid's current address, and a restarted control plane may not have started it yet.
            await this.ensureTenantNetwork(docker, networkMode, ownerLogin);
        }
        return {
            docker,
            image: this.keptBackendImages.get(tenant) ?? this.getTenantImage(),
            user: '1001:1001',
            network: networkMode,
            directEgressNetwork: this.tenantDirectEgressNetworkFor(networkMode, ownerLogin),
            egressEnv: this.tenantEgressProxyEnv(),
            roots: [
                { kind: 'repos', backendPath: `${TENANT_BACKEND_REPOS_MOUNT}/${segment}`, hostPath: mounts.reposRoot, source: this.dockerMountSource(mounts.reposRoot, 'repos') },
                { kind: 'worktrees', backendPath: `${TENANT_BACKEND_WORKTREES_MOUNT}/${segment}`, hostPath: mounts.worktreesRoot, source: this.dockerMountSource(mounts.worktreesRoot, 'worktrees') },
                { kind: 'parallel', backendPath: `${TENANT_BACKEND_PARALLEL_MOUNT}/${segment}`, hostPath: mounts.parallelRoot, source: this.dockerMountSource(mounts.parallelRoot, 'parallel') },
                { kind: 'tenant-config', backendPath: TENANT_BACKEND_QAAP_HOME_MOUNT, hostPath: tenantDataRoot, source: this.dockerMountSource(tenantDataRoot, 'tenant-config') },
            ],
            runtime: this.getTenantRuntime(ownerLogin),
            cgroupParent: qaapTenantCgroupParent(ownerLogin),
            extraHosts: options.forCreate ? await this.tenantRunscExtraHosts(docker, networkMode, ownerLogin) : undefined,
        };
    }

    /**
     * Every Docker node that can run task sandboxes, with the tenant image they run. The broker
     * populates each node's agent toolchain volume from it at boot, before any task needs it. A
     * node that fails verification is left out: its first sandbox populates the volume as before.
     */
    async taskSandboxToolchainPlacements(): Promise<Array<{ readonly docker: Dockerode; readonly image: string; readonly nodeId: string }>> {
        assertQaapDockerControlPlane(process.env);
        const image = this.getTenantImage();
        const nodes = await Promise.all(this.getDockerNodeClients().map(async node => {
            try {
                await this.verifyDockerNode(node);
                return [{ docker: node.docker, image, nodeId: node.config.id }];
            } catch (error) {
                console.warn(`[qaap-docker] Docker node ${node.config.id} skipped for the toolchain prewarm: ${(error as Error).message}`);
                return [];
            }
        }));
        return nodes.flat();
    }

    protected async getDocker(ownerLogin?: string): Promise<Dockerode> {
        assertQaapDockerControlPlane(process.env);
        const node = this.dockerNodeForTenant(ownerLogin);
        await this.verifyDockerNode(node);
        return node.docker;
    }

    protected async getDockerWithInfo(ownerLogin?: string): Promise<{ docker: Dockerode; prefetchedInfo?: QaapDockerRuntimeInfo }> {
        if (this.getDocker !== QaapDockerOrchestrator.prototype.getDocker) {
            return { docker: await this.getDocker(ownerLogin) };
        }
        assertQaapDockerControlPlane(process.env);
        const node = this.dockerNodeForTenant(ownerLogin);
        const prefetchedInfo = await this.verifyDockerNode(node);
        return { docker: node.docker, prefetchedInfo };
    }

    /** A container selected for gVisor is never created on a daemon that cannot provide it, in any deployment. */
    protected async assertRunscAvailable(ownerLogin?: string, prefetchedInfo?: QaapDockerRuntimeInfo): Promise<void> {
        if (this.getTenantRuntime(ownerLogin) === 'runsc') {
            await this.verifyRunscDockerNode(this.dockerNodeForTenant(ownerLogin), ownerLogin, prefetchedInfo);
        }
    }

    protected async verifyRunscDockerNode(
        node: QaapDockerNodeClient,
        ownerLogin?: string,
        prefetchedInfo?: QaapDockerRuntimeInfo,
    ): Promise<void> {
        if (this.getTenantRuntime(ownerLogin) !== 'runsc' || Date.now() - (this.verifiedRunscNodeAt.get(node.config.id) ?? -Infinity) < RUNSC_DAEMON_RECHECK_MS) {
            return;
        }
        const info = prefetchedInfo ?? await node.docker.info() as QaapDockerRuntimeInfo;
        const problem = qaapRunscDaemonProblem(info, isQaapHostedRuntime(process.env));
        if (problem) {
            throw new Error(`Refusing to start a gVisor tenant on Docker node ${node.config.id}: ${problem}.`);
        }
        this.verifiedRunscNodeAt.set(node.config.id, Date.now());
    }

    protected async verifyDockerNode(node: QaapDockerNodeClient): Promise<QaapDockerRuntimeInfo | undefined> {
        if (isQaapHostedRuntime(process.env) && !this.verifiedDockerNodeIds.has(node.config.id)) {
            const info = await node.docker.info() as QaapDockerRuntimeInfo & { SecurityOptions?: readonly string[] };
            const rootless = (info.SecurityOptions ?? []).some(option => /rootless/i.test(option));
            if (!rootless) {
                throw new Error(`Refusing hosted Docker control-plane access: Docker node ${node.config.id} did not report rootless mode.`);
            }
            const seccompProblem = this.dockerDaemonSeccompProblem(info.SecurityOptions ?? []);
            if (seccompProblem) {
                throw new Error(`Refusing hosted Docker control-plane access: Docker node ${node.config.id} ${seccompProblem}.`);
            }
            this.verifiedDockerNodeIds.add(node.config.id);
            return info;
        }
        return undefined;
    }

    /**
     * Tenant containers rely on the daemon's seccomp profile to block the syscalls kernel exploits use most
     * (io_uring, user namespaces, bpf, keyctl, userfaultfd, mount). The code never sets a per-container profile,
     * so a daemon running without seccomp, or with `seccomp-profile=unconfined`, would silently drop that layer.
     * @param securityOptions the daemon's `docker info` SecurityOptions, e.g. `name=seccomp,profile=builtin`.
     * @returns why the daemon is unacceptable, or undefined when seccomp is enforced.
     */
    protected dockerDaemonSeccompProblem(securityOptions: readonly string[]): string | undefined {
        const seccomp = securityOptions.find(option => /(^|,)name=seccomp(,|$)/.test(option));
        if (!seccomp) {
            return 'did not report seccomp';
        }
        if (/(^|,)profile=unconfined(,|$)/.test(seccomp)) {
            return 'runs seccomp unconfined';
        }
        return undefined;
    }

    protected async verifiedDockerNodesForTenant(ownerLogin?: string): Promise<readonly QaapDockerNodeClient[]> {
        assertQaapDockerControlPlane(process.env);
        const nodes = this.orderDockerNodesForTenant(ownerLogin);
        if (isQaapHostedRuntime(process.env)) {
            await Promise.all(nodes.map(node => this.verifyDockerNode(node)));
        }
        return nodes;
    }

    protected getDockerNodeClients(): readonly QaapDockerNodeClient[] {
        if (!process.env.QAAP_DOCKER_NODES?.trim() && this.docker) {
            return [{
                config: {
                    id: 'default',
                    dockerHost: process.env.DOCKER_HOST?.trim() || '',
                    ...(process.env.DOCKER_CERT_PATH?.trim() ? { certPath: process.env.DOCKER_CERT_PATH.trim() } : {}),
                    ...(process.env.DOCKER_TLS_VERIFY !== undefined ? { tlsVerify: this.isTruthy(process.env.DOCKER_TLS_VERIFY) } : {}),
                    ...(process.env.QAAP_DOCKER_PUBLISH_HOST_IP?.trim() ? { publishHostIp: process.env.QAAP_DOCKER_PUBLISH_HOST_IP.trim() } : {}),
                },
                docker: this.docker,
            }];
        }
        if (!this.dockerNodeConfigs) {
            this.dockerNodeConfigs = resolveQaapDockerNodes(process.env);
        }
        return this.dockerNodeConfigs.map(config => {
            const existing = this.dockerNodeClients.get(config.id);
            if (existing) {
                return existing;
            }
            const client = { config, docker: this.createDockerClient(config) };
            this.dockerNodeClients.set(config.id, client);
            if (config.id === 'default') {
                this.docker = client.docker;
            }
            return client;
        });
    }

    protected dockerNodeForTenant(ownerLogin?: string): QaapDockerNodeClient {
        const nodes = this.getDockerNodeClients();
        if (nodes.length === 1) {
            return nodes[0];
        }
        return this.orderDockerNodesForTenant(ownerLogin)[0];
    }

    /** Rendezvous hashing keeps an existing tenant on its node when another node is added. */
    protected orderDockerNodesForTenant(ownerLogin?: string): readonly QaapDockerNodeClient[] {
        const tenant = ownerLogin?.trim().toLowerCase() || '__anonymous__';
        return [...this.getDockerNodeClients()].sort((left, right) => {
            const leftScore = crypto.createHash('sha256').update(`${tenant}\u0000${left.config.id}`).digest('hex');
            const rightScore = crypto.createHash('sha256').update(`${tenant}\u0000${right.config.id}`).digest('hex');
            return rightScore.localeCompare(leftScore);
        });
    }

    protected createDockerClient(config: QaapDockerNodeConfig): Dockerode {
        const configured = config.dockerHost;
        if (configured.startsWith('unix://')) {
            return new Dockerode({ socketPath: configured.slice('unix://'.length) });
        }
        if (configured.startsWith('npipe://')) {
            // Docker Desktop exposes its engine through a named pipe. Dockerode expects the Win32
            // pipe path without the `npipe:` URI scheme.
            return new Dockerode({ socketPath: configured.slice('npipe://'.length) });
        }
        const endpoint = new URL(configured);
        const tls = endpoint.protocol === 'https:'
            || config.tlsVerify === true
            || this.isTruthy(process.env.DOCKER_TLS_VERIFY);
        const certPath = config.certPath || process.env.DOCKER_CERT_PATH?.trim();
        const tlsOptions = tls && certPath ? {
            ca: fs.readFileSync(path.join(certPath, 'ca.pem')),
            cert: fs.readFileSync(path.join(certPath, 'cert.pem')),
            key: fs.readFileSync(path.join(certPath, 'key.pem')),
        } : {};
        return new Dockerode({
            protocol: tls ? 'https' : 'http',
            host: endpoint.hostname,
            port: Number.parseInt(endpoint.port || (tls ? '2376' : '2375'), 10),
            ...tlsOptions,
        });
    }

    protected isTruthy(value: string | undefined): boolean {
        const normalized = value?.trim().toLowerCase();
        return normalized === '1' || normalized === 'true' || normalized === 'yes';
    }

    protected dockerAdvertiseHost(config: QaapDockerNodeConfig): string {
        if (config.advertiseHost) {
            return config.advertiseHost;
        }
        try {
            const endpoint = new URL(config.dockerHost);
            return endpoint.hostname || '127.0.0.1';
        } catch {
            return '127.0.0.1';
        }
    }

    protected dockerCliGlobalArgs(ownerLogin?: string): string[] {
        const node = this.dockerNodeForTenant(ownerLogin).config;
        if (!/^(tcp|http|https):\/\//i.test(node.dockerHost)) {
            return [];
        }
        const args = ['--host', node.dockerHost];
        const tls = node.dockerHost.startsWith('https://') || node.tlsVerify === true || this.isTruthy(process.env.DOCKER_TLS_VERIFY);
        if (tls) {
            args.push('--tlsverify');
            const certPath = node.certPath || process.env.DOCKER_CERT_PATH?.trim();
            if (certPath) {
                args.push('--tlscacert', path.join(certPath, 'ca.pem'), '--tlscert', path.join(certPath, 'cert.pem'), '--tlskey', path.join(certPath, 'key.pem'));
            }
        }
        return args;
    }

    /**
     * Resolve Docker to an executable path for terminal PTYs. Theia validates the requested
     * terminal shell with fs.accessSync; a bare `docker` therefore gets rejected as an invalid
     * shell before the PTY starts, while its arguments still contain `docker exec ...`.
     * Keep the bare command as a portable fallback for development environments where Docker is
     * only resolved by the process PATH (and for Windows, where Theia accepts command names).
     */
    protected dockerCliExecutable(): string {
        if (process.platform === 'win32') {
            return 'docker';
        }
        const configured = process.env.QAAP_DOCKER_CLI_PATH?.trim();
        const candidates = [
            ...(configured ? [configured] : []),
            ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(directory => path.join(directory, 'docker')),
        ];
        for (const candidate of candidates) {
            if (!path.isAbsolute(candidate)) {
                continue;
            }
            try {
                fs.accessSync(candidate, fs.constants.X_OK);
                return candidate;
            } catch {
                // Keep searching; the Docker CLI may be installed in a later PATH entry.
            }
        }
        return 'docker';
    }

    protected dockerPublishHostIp(config: QaapDockerNodeConfig): string {
        const configured = config.publishHostIp || process.env.QAAP_DOCKER_PUBLISH_HOST_IP?.trim();
        const remote = /^(tcp|http|https):\/\//i.test(config.dockerHost);
        if (remote && !configured) {
            throw new Error(`Docker node ${config.id} requires publishHostIp or QAAP_DOCKER_PUBLISH_HOST_IP for backend-per-tenant routing.`);
        }
        return configured || '127.0.0.1';
    }

    /** Legacy repo container API retained for compatibility with explicit callers. */
    async ensureContainer(repoKey: string, workspaceUri: string, ownerLogin?: string): Promise<QaapDockerEnsureResult> {
        // Keep the old method name for callers compiled against the original API, but never
        // retain its old repo-scoped, weak container policy. All execution now goes through the
        // same tenant-root mount and inspect-validated worker as the cloud path.
        const target = this.tenantTargetForWorkspace(workspaceUri);
        return this.ensureTenantContainer(ownerLogin || target.segment, target.root);
    }

    async stopContainer(repoKey: string, ownerLogin?: string): Promise<void> {
        // See ensureContainer(): compatibility aliases must not expose an unscoped lifecycle.
        await this.stopTenantContainer(ownerLogin);
    }

    protected containerNameFor(repoKey: string, ownerLogin?: string): string {
        const tenant = ownerLogin && ownerLogin.trim() ? ownerLogin.trim().toLowerCase() : '__anonymous__';
        const hash = crypto.createHash('sha256').update(`${tenant}\u0000${repoKey}`).digest('hex').slice(0, 12);
        return qaapDockerName(`${QAAP_CONTAINER_PREFIX}${hash}`);
    }

    /** Stable container name: all repositories, previews, jobs and terminals for a tenant share it. */
    containerNameForTenant(ownerLogin?: string): string {
        const tenant = ownerLogin && ownerLogin.trim() ? ownerLogin.trim().toLowerCase() : '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`qaap-tenant-${hash}`);
    }

    /** One Docker network per tenant prevents workers from joining a shared bridge. */
    tenantNetworkNameFor(ownerLogin?: string): string {
        const tenant = ownerLogin && ownerLogin.trim() ? ownerLogin.trim().toLowerCase() : '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant-network\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`${QAAP_TENANT_NETWORK_PREFIX}${hash}`);
    }

    protected tenantDirectEgressNetworkNameFor(ownerLogin?: string): string {
        const tenant = ownerLogin && ownerLogin.trim() ? ownerLogin.trim().toLowerCase() : '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant-direct-egress\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`${QAAP_TENANT_DIRECT_EGRESS_NETWORK_PREFIX}${hash}`);
    }

    protected tenantDirectEgressNetworkFor(networkMode: string, ownerLogin?: string): string | undefined {
        return networkMode !== 'none' && Object.keys(this.tenantEgressProxyEnv()).length === 0
            ? this.tenantDirectEgressNetworkNameFor(ownerLogin)
            : undefined;
    }

    /** Resolve the only host directory that may be exposed to a tenant container. */
    tenantRootForWorkspace(workspaceUri: string): string {
        return this.tenantTargetForWorkspace(workspaceUri).root;
    }

    tenantTargetForWorkspace(workspaceUri: string): { root: string; segment: string } {
        const hostPath = this.hostPathFromUri(workspaceUri);
        const target = resolveTenantIsolationRoot(resolveQaapReposRoot(), resolveQaapWorktreesRoot(), hostPath);
        if (!target) {
            throw new Error(`Refusing to mount a workspace outside a canonical tenant tree: ${hostPath}`);
        }
        return target;
    }

    /** Whether a validated tenant container is available for synchronous docker-exec wrappers. */
    /**
     * Public-URL settings a tenant backend needs to mint preview URLs that the control plane routes
     * back to it (isolated preview hosts, share links). Part of the backend contract: a change
     * recreates stale backends.
     */
    /**
     * Broker-mode task sandboxes (doc/qaap-task-sandbox.md): the tenant backend asks this control
     * plane for them over the sandbox link, so it only gets the flag when the broker runs here.
     */
    protected tenantBackendTaskSandboxEnv(): string[] {
        return /^(1|true)$/i.test(process.env.QAAP_TASK_SANDBOX?.trim() ?? '')
            ? ['QAAP_TASK_SANDBOX=1', ...(isQaapSandboxDirectExecEnabled() ? [] : [`${QAAP_SANDBOX_DIRECT_EXEC_ENV}=0`])]
            : [];
    }

    /**
     * Agent delegation (per-task qaaq MCP server): the tenant backend launches the agents and evaluates
     * `isQaapAgentDelegationEnabled(process.env)`, so the control plane's flag and the two optional
     * limits must reach it. Only positive integers pass for the limits (no smuggled variables).
     */
    protected tenantBackendDelegationEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        if (!isQaapAgentDelegationEnabled(env)) {
            return [];
        }
        return [`${QAAP_AGENT_DELEGATION_ENV}=1`, ...[QAAP_AGENT_DELEGATION_MAX_CONCURRENT_ENV, QAAP_AGENT_DELEGATION_WAIT_CAP_ENV]
            .map(key => [key, env[key]?.trim()] as const)
            .filter((entry): entry is readonly [string, string] => !!entry[1] && /^[1-9]\d*$/.test(entry[1]))
            .map(([key, value]) => `${key}=${value}`)];
    }

    /**
     * Whether a backend container's env carries exactly the delegation settings the control plane
     * expects: missing ones (flag turned on or a limit added) and stale ones (flag turned off, a
     * limit removed or changed) both make the backend stale so it is recreated.
     */
    protected tenantBackendDelegationEnvIsCurrent(containerEnv: ReadonlySet<string>, expected: string[] = this.tenantBackendDelegationEnv()): boolean {
        const managedKeys = [QAAP_AGENT_DELEGATION_ENV, QAAP_AGENT_DELEGATION_MAX_CONCURRENT_ENV, QAAP_AGENT_DELEGATION_WAIT_CAP_ENV];
        return expected.every(entry => containerEnv.has(entry))
            && [...containerEnv].every(entry => !managedKeys.some(key => entry.startsWith(`${key}=`)) || expected.includes(entry));
    }

    /**
     * Agent interactive browser preview tools (`QAAP_AGENT_PREVIEW_TOOLS`): forwarded to tenant backends
     * so every harness can inspect and interact with the running preview.
     */
    protected tenantBackendPreviewToolsEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        return isQaapAgentPreviewToolsEnabled(env) ? [`${QAAP_AGENT_PREVIEW_TOOLS_ENV}=1`] : [];
    }

    protected tenantBackendPreviewToolsEnvIsCurrent(containerEnv: ReadonlySet<string>, expected: string[] = this.tenantBackendPreviewToolsEnv()): boolean {
        return expected.every(entry => containerEnv.has(entry))
            && [...containerEnv].every(entry => !entry.startsWith(`${QAAP_AGENT_PREVIEW_TOOLS_ENV}=`) || expected.includes(entry));
    }

    /**
     * ACP harness flags (doc/qaap-acp-bridge.md): the tenant backend spawns the agents and reads
     * `QAAP_HARNESS_ACP_<FLAVOR>` there. Copilot, Grok and Antigravity are on by default, so a control plane `0` (the
     * kill switch) must reach the tenant too. Only the normalized `=0` or `=1` of a recognized word passes, never the
     * raw value; an unset or unrecognized flag forwards nothing and the tenant applies the same default.
     */
    protected tenantBackendHarnessAcpEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        return QAAP_TENANT_HARNESS_ACP_FLAGS.flatMap(key => {
            const value = normalizeQaapAcpFlagValue(env[key]);
            return value === undefined ? [] : [`${key}=${value}`];
        });
    }

    /** Whether a backend container's env carries exactly the ACP flags the control plane has on (else it is recreated). */
    protected tenantBackendHarnessAcpEnvIsCurrent(containerEnv: ReadonlySet<string>, expected: string[] = this.tenantBackendHarnessAcpEnv()): boolean {
        return expected.every(entry => containerEnv.has(entry))
            && [...containerEnv].every(entry => !QAAP_TENANT_HARNESS_ACP_FLAGS.some(key => entry.startsWith(`${key}=`)) || expected.includes(entry));
    }

    /**
     * Tasks started from GitHub issues (doc/qaap-external-task-inputs.md): the tenant backend owns the opt-in,
     * the intake route and the notifier, so it needs the flag; the webhook secret stays on the control plane.
     */
    protected tenantBackendExternalTaskEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        if (!/^(1|true|on|yes)$/i.test(env.QAAP_EXTERNAL_TASKS_GITHUB?.trim() ?? '')) {
            return [];
        }
        return ['QAAP_EXTERNAL_TASKS_GITHUB=1', ...['QAAP_EXTERNAL_TASKS_AGENT', 'QAAP_EXTERNAL_TASKS_MAX_ACTIVE']
            .map(key => [key, env[key]?.trim()] as const)
            .filter((entry): entry is readonly [string, string] => !!entry[1] && /^[A-Za-z0-9_.:@/-]+$/.test(entry[1]))
            .map(([key, value]) => `${key}=${value}`)];
    }

    /**
     * Desktop ↔ cloud handoff (doc/qaap-cloud-handoff.md): the import/export routes run in the tenant backend that owns
     * the conversations, behind the same flag as the control plane's link and forwarding routes.
     */
    protected tenantBackendCloudHandoffEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        return /^(1|true|on|yes)$/i.test(env.QAAP_CLOUD_HANDOFF?.trim() ?? '') ? ['QAAP_CLOUD_HANDOFF=1'] : [];
    }

    /**
     * PR autofix (doc/qaap-pr-autofix.md) runs in the tenant backend that owns the conversations, so the flag and
     * its numeric limits travel with it; turning the flag off recreates the backends that still carry it.
     */
    protected tenantBackendPrAutofixEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        if (!/^(1|true|on|yes)$/i.test(env.QAAP_PR_AUTOFIX?.trim() ?? '')) {
            return [];
        }
        return ['QAAP_PR_AUTOFIX=1', ...['QAAP_PR_AUTOFIX_MAX_ATTEMPTS', 'QAAP_PR_AUTOFIX_MAX_ACTIVE', 'QAAP_PR_AUTOFIX_SETTLE_MS']
            .map(key => [key, env[key]?.trim()] as const)
            .filter((entry): entry is readonly [string, string] => !!entry[1] && /^\d{1,9}$/.test(entry[1]))
            .map(([key, value]) => `${key}=${value}`)];
    }

    /**
     * The plugin API flag (`QAAP_PLUGINS`) is read by the tenant backend that serves the plugin routes, so it travels with
     * it; turning it off recreates the backends that still carry it. Only the flag is forwarded, never `QAAP_PLUGINS_DB_PATH`
     * (tenants keep their database in their own persistent `~/.qaap`). Only `1` or `true` enable it, as in the backend parser.
     */
    protected tenantBackendPluginsEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        return /^(1|true)$/i.test(env.QAAP_PLUGINS?.trim() ?? '') ? ['QAAP_PLUGINS=1'] : [];
    }

    /** Whether a tenant backend's environment still matches the plugin flag (turning it off must recreate it). */
    protected tenantBackendPluginsEnvIsCurrent(containerEnv: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env): boolean {
        return this.tenantBackendPluginsEnv(env).length > 0 || ![...containerEnv].some(entry => entry.startsWith('QAAP_PLUGINS='));
    }

    /**
     * A tenant backend created as container uid 0 (always the case when hosted) must drop every agent
     * to `QAAP_AGENT_UID`; the flag makes it refuse to spawn agents if it ever finds itself non-root
     * (stale or tampered container), instead of running them under its own uid. A local, non-rootless
     * backend keeps its non-root container uid and inherits that identity, as before.
     */
    protected tenantBackendAgentDropEnv(ownerLogin?: string): string[] {
        return [
            ...this.getTenantContainerUser().startsWith('0:') ? ['QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP=1'] : [],
            ...this.getTenantRuntime(ownerLogin) === 'runsc' ? [`${QAAP_TENANT_AGENT_ACCESS_ENV}=${QAAP_TENANT_AGENT_ACCESS_GROUP}`] : [],
        ];
    }

    /**
     * Limits enforced by the tenant backend itself: abuse limits (per-login API rate limit, live
     * previews per owner) and the agent-concurrency guardrails. Authenticated traffic and agent
     * processes run there, so the control plane's values, including the documented `0` switch-off,
     * must reach it. Without the concurrency caps a tenant backend fell back to its built-in 16
     * agents / 8 per user and unbounded verification passes inside one memory-limited container.
     * `QAAP_RPC_COMPRESSION=0` (plain RPC sockets) travels the same way. Only plain non-negative numbers pass.
     */
    protected tenantBackendLimitsEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        return [
            'QAAP_API_RATE_LIMIT_BURST', 'QAAP_API_RATE_LIMIT_PER_SECOND', 'QAAP_PREVIEW_MAX_PER_OWNER',
            'QAAP_MAX_CONCURRENT_AGENTS', 'QAAP_MAX_CONCURRENT_AGENTS_PER_USER', 'QAAP_MAX_CONCURRENT_AGENTS_PER_REPO',
            'QAAP_AGENT_VERIFY_MAX_CONCURRENT', 'QAAP_MAX_PARALLEL_VARIANTS', QAAP_RPC_COMPRESSION_ENV,
        ]
            .map(key => [key, env[key]?.trim()] as const)
            .filter((entry): entry is readonly [string, string] => !!entry[1] && /^\d+(\.\d+)?$/.test(entry[1]))
            .map(([key, value]) => `${key}=${value}`);
    }

    /**
     * Master key that seals the tenant backend's stored API keys and GitHub tokens (`QAAP_SECRETS_KEYS`).
     * Passed only to the backend container, never to agent processes (see QAAP_BACKEND_ONLY_ENV). Kept out
     * of the recreate check, so existing tenant containers pick the key up when they are next recreated.
     */
    protected tenantBackendSecretsEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        const value = env.QAAP_SECRETS_KEYS?.trim();
        return value && /^[A-Za-z0-9_.:,+/=-]+$/.test(value) ? [`QAAP_SECRETS_KEYS=${value}`] : [];
    }

    protected tenantBackendPublicUrlEnv(env: NodeJS.ProcessEnv = process.env): string[] {
        return ['QAAP_OAUTH_PUBLIC_URL', 'QAAP_PREVIEW_BASE_DOMAIN', 'QAAP_PREVIEW_ALLOW_SAME_SITE', 'QAAP_PREVIEW_SHARE_TTL_HOURS']
            .map(key => [key, env[key]?.trim()] as const)
            .filter((entry): entry is readonly [string, string] => !!entry[1] && !/[\r\n\0]/.test(entry[1]))
            .map(([key, value]) => `${key}=${value}`);
    }

    isTenantContainerReady(ownerLogin: string | undefined, tenantRootHostPath: string): boolean {
        const name = this.containerNameForTenant(ownerLogin);
        const requested = this.normalizeHostPath(tenantRootHostPath);
        const mounts = this.tenantMounts.get(name);
        if (mounts) {
            return [mounts.reposRoot, mounts.worktreesRoot, mounts.parallelRoot].includes(requested);
        }
        return this.tenantRoots.get(name) === requested;
    }

    /**
     * Create or validate one hardened, non-root worker container per tenant. Existing containers are
     * inspected rather than blindly reused. A weaker or differently mounted container is fatal.
     */
    async ensureTenantContainer(ownerLogin: string | undefined, tenantRootHostPath: string): Promise<QaapDockerEnsureResult> {
        if (!this.isEnabled()) {
            throw new Error('Tenant container isolation requires QAAP_CLOUD_MODE=docker.');
        }
        const name = this.containerNameForTenant(ownerLogin);
        const mounts = this.tenantMountsForRoot(tenantRootHostPath);
        if (ownerLogin?.trim()) {
            const expectedSegment = tenantSegmentKey(ownerLogin);
            const actualSegment = path.basename(mounts.reposRoot).toLowerCase();
            if (actualSegment !== expectedSegment) {
                throw new Error(`Tenant identity ${ownerLogin} does not match the requested tenant root ${tenantRootHostPath}.`);
            }
        }
        const existing = this.tenantEnsurePromises.get(name);
        if (existing) {
            return existing;
        }
        const networkMode = this.getTenantNetworkMode(ownerLogin);
        const coldStartAt = Date.now();
        const wasReady = this.isTenantContainerReady(ownerLogin, mounts.reposRoot);
        const promise = this.boundTenantEnsure(this.shareTenantEnsureOperation(`container:${name}`, () => this.createOrValidateTenantContainer(
            name,
            mounts,
            networkMode,
            ownerLogin,
        )), `container ${name}`);
        this.tenantEnsurePromises.set(name, promise);
        try {
            const result = await promise;
            if (!wasReady) {
                this.runtimeMetrics?.recordColdStart(Date.now() - coldStartAt);
            }
            this.runtimeStore?.setState(ownerLogin || name, 'active', {
                workerContainerId: result.containerId,
                lastActivityAt: new Date().toISOString(),
                idleSince: undefined,
                stoppedAt: undefined,
                destroyAfter: undefined,
                lastError: undefined,
            });
            return result;
        } finally {
            if (this.tenantEnsurePromises.get(name) === promise) {
                this.tenantEnsurePromises.delete(name);
            }
        }
    }

    protected async createOrValidateTenantContainer(
        name: string,
        mounts: QaapTenantMountSet,
        networkMode: string,
        ownerLogin?: string,
    ): Promise<QaapDockerEnsureResult> {
        const { docker, prefetchedInfo } = await this.getDockerWithInfo(ownerLogin);
        await this.tenantResourceSizing?.refresh(ownerLogin);
        await this.assertRunscAvailable(ownerLogin, prefetchedInfo);
        const dockerMounts = this.tenantMountsForDocker(mounts);
        for (const root of Object.values(mounts)) {
            fs.mkdirSync(root, { recursive: true });
        }
        if (networkMode !== 'none') {
            await this.ensureTenantNetwork(docker, networkMode, ownerLogin);
        }
        const directEgressNetwork = this.tenantDirectEgressNetworkFor(networkMode, ownerLogin);
        const tenantEgressNetwork = networkMode === 'none' ? undefined : this.tenantDirectEgressNetworkNameFor(ownerLogin);
        const extraHosts = await this.tenantRunscExtraHosts(docker, networkMode, ownerLogin);
        if (directEgressNetwork) {
            await this.ensureTenantDirectEgressNetwork(docker, directEgressNetwork, ownerLogin);
        }
        let container: Dockerode.Container;
        let inspect: Dockerode.ContainerInspectInfo;
        try {
            container = docker.getContainer(name);
            inspect = await container.inspect();
            inspect = await this.syncTenantResourceLimits(docker, name, inspect, ownerLogin);
            if (tenantEgressNetwork) {
                if (directEgressNetwork
                    && !this.tenantContainerMatches(inspect, mounts, networkMode, directEgressNetwork)
                    && this.tenantContainerMatches(inspect, mounts, networkMode)) {
                    // Upgrade a valid pre-egress worker in place. The internal bridge has no default
                    // route; Docker selects the newly attached non-internal bridge for outbound traffic.
                    await docker.getNetwork(directEgressNetwork).connect({ Container: name });
                    inspect = await container.inspect();
                } else if (!directEgressNetwork
                    && this.tenantContainerHasExpectedNetworks(inspect, networkMode, tenantEgressNetwork)
                    && this.isManagedTenantContainerFor(inspect, ownerLogin)) {
                    // Remove the direct route immediately when an allowlist proxy is enabled, even
                    // if a busy worker must continue running with its prior environment for now.
                    await docker.getNetwork(tenantEgressNetwork).disconnect({ Container: name, Force: true });
                    inspect = await container.inspect();
                }
            }
            if (!this.tenantContainerMatches(inspect, mounts, networkMode, directEgressNetwork, extraHosts) || !(await this.runsCurrentTenantImage(docker, inspect))) {
                if (!this.isManagedTenantContainerFor(inspect, ownerLogin)) {
                    throw new Error(`Tenant container ${name} has an unexpected mount or security configuration; refusing to reuse it.`);
                }
                // Tenant workers are disposable data-plane containers: all user data lives in the
                // three bind-mounted roots above. Recreate a managed worker when the serving image
                // or hardening contract changed after a control-plane deploy. Unlabelled or
                // differently-owned containers still fail closed below.
                console.warn(`[qaap-docker] Recreating stale tenant container ${name}.`);
                await container.remove({ force: true });
                const recreated = Object.assign(new Error(`Tenant container ${name} was removed for recreation.`), { statusCode: 404 });
                throw recreated;
            }
            if (!inspect.State.Running) {
                await container.start();
            }
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
            const user = this.getTenantContainerUser();
            container = await docker.createContainer({
                name,
                Image: this.getTenantImage(),
                Tty: true,
                OpenStdin: true,
                WorkingDir: WORKSPACE_MOUNT,
                Cmd: ['/bin/bash'],
                // The image HEALTHCHECK probes the Theia backend on :4873, which never runs in a
                // worker (it only hosts exec'd shells and dev servers), so the inherited check
                // reported every working tenant as unhealthy. Tenant backends keep the image check.
                Healthcheck: { Test: ['NONE'] },
                User: user,
                Env: [
                    `HOME=${this.getTenantContainerHome()}`,
                    'USER=qaap-tenant',
                    'LOGNAME=qaap-tenant',
                    ...Object.entries(this.tenantEgressProxyEnv()).map(([key, value]) => `${key}=${value}`),
                ],
                Labels: {
                    'com.qaap.managed': 'true',
                    ...qaapDockerNamespaceLabels(),
                    'com.qaap.tenant-container': 'true',
                    'com.qaap.tenant-name': name,
                    'com.qaap.tenant-login': (ownerLogin?.trim() || '__anonymous__').toLowerCase(),
                },
                HostConfig: {
                    LogConfig: resolveQaapDockerLogConfig(),
                    // Docker's tini as PID 1 reaps orphaned grandchildren (killed dev servers,
                    // detached shells); zombies otherwise count against PidsLimit.
                    Init: true,
                    // Mount only this tenant's three storage roots. The worker never receives the
                    // shared parent, another tenant's root, or the backend's host filesystem.
                    Binds: [
                        `${dockerMounts.reposRoot}:${WORKSPACE_MOUNT}:rw`,
                        `${dockerMounts.worktreesRoot}:${WORKTREES_MOUNT}:rw`,
                        `${dockerMounts.parallelRoot}:${PARALLEL_MOUNT}:rw`,
                    ],
                    Memory: this.getTenantMemoryLimitFor(ownerLogin),
                    MemorySwap: this.getTenantMemoryLimitFor(ownerLogin),
                    NanoCpus: this.getTenantCpuLimitFor(ownerLogin),
                    PidsLimit: this.getTenantPidsLimitFor(ownerLogin),
                    SecurityOpt: ['no-new-privileges:true'],
                    CapDrop: ['ALL'],
                    ReadonlyRootfs: true,
                    Tmpfs: { '/tmp': this.getTenantTmpfsOptions() },
                    NetworkMode: networkMode,
                    AutoRemove: false,
                    ...this.tenantRuntimeHostConfig(ownerLogin, extraHosts),
                },
            });
            if (directEgressNetwork) {
                // Internal bridges have no default route. Attach the only non-internal network
                // before start so Docker selects its gateway for outbound tenant traffic.
                await docker.getNetwork(directEgressNetwork).connect({ Container: name });
            }
            await container.start();
        }
        inspect = await container.inspect();
        if (!inspect.State.Running || !this.tenantContainerMatches(inspect, mounts, networkMode, directEgressNetwork, extraHosts)) {
            throw new Error(`Tenant container ${name} did not start with the required isolated configuration.`);
        }
        this.tenantRoots.set(name, mounts.reposRoot);
        this.tenantMounts.set(name, mounts);
        return { containerId: inspect.Id, containerName: name, workspaceMount: WORKSPACE_MOUNT, hostPath: mounts.reposRoot };
    }

    protected isManagedTenantContainerFor(
        inspect: Dockerode.ContainerInspectInfo,
        ownerLogin?: string,
    ): boolean {
        const raw = inspect as Dockerode.ContainerInspectInfo & {
            Config?: { Labels?: Record<string, string> };
        };
        const labels = raw.Config?.Labels ?? {};
        const tenantLogin = (ownerLogin?.trim() || '__anonymous__').toLowerCase();
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-container'] === 'true'
            && labels['com.qaap.tenant-login'] === tenantLogin;
    }

    protected backendContainerNameForTenant(ownerLogin?: string): string {
        const tenant = ownerLogin && ownerLogin.trim() ? ownerLogin.trim().toLowerCase() : '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant-backend\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`qaap-backend-${hash}`);
    }

    protected backendIngressRelayNameForTenant(ownerLogin?: string): string {
        const tenant = ownerLogin?.trim().toLowerCase() || '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant-backend-ingress\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`qaap-ingress-${hash}`);
    }

    protected backendIngressNetworkNameForTenant(ownerLogin?: string): string {
        const tenant = ownerLogin?.trim().toLowerCase() || '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant-ingress-network\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`${QAAP_TENANT_INGRESS_NETWORK_PREFIX}${hash}`);
    }

    protected tenantBackendSecret(ownerLogin: string): string {
        const master = process.env.QAAP_TENANT_BACKEND_MASTER_SECRET?.trim();
        if (!master || master.length < 32) {
            throw new Error('QAAP_TENANT_BACKEND_MASTER_SECRET must contain at least 32 characters in backend-per-tenant mode.');
        }
        return crypto.createHmac('sha256', master).update(`tenant-backend\u0000${ownerLogin.toLowerCase()}`).digest('hex');
    }

    protected async createOrValidateTenantBackend(
        ownerLogin: string,
        tenantRootHostPath: string,
        options: QaapTenantBackendEnsureOptions = {},
    ): Promise<QaapTenantBackendTarget> {
        // The refresher persists candidates under canonical login keys. Use the same identity throughout its
        // container specification, but preserve legacy mixed-case identity while the refresher is disabled.
        ownerLogin = this.tenantBackendIdentityLogin(ownerLogin);
        const wake = new QaapTenantBackendWakeTimeline();
        this.tenantBackendWakeTimelines.set(ownerLogin.trim().toLowerCase(), wake);
        const node = this.dockerNodeForTenant(ownerLogin);
        const { docker, prefetchedInfo } = await this.getDockerWithInfo(ownerLogin);
        const name = this.backendContainerNameForTenant(ownerLogin);
        await this.tenantResourceSizing?.refresh(ownerLogin);
        const mounts = this.tenantMountsForRoot(tenantRootHostPath);
        const dockerMounts = this.tenantMountsForDocker(mounts);
        const expectedSegment = tenantSegmentKey(ownerLogin);
        const actualSegment = path.basename(mounts.reposRoot).toLowerCase();
        if (actualSegment !== expectedSegment) {
            throw new Error(`Tenant identity ${ownerLogin} does not match the requested backend root ${tenantRootHostPath}.`);
        }
        await this.assertRunscAvailable(ownerLogin, prefetchedInfo);
        const networkMode = this.getTenantNetworkMode(ownerLogin);
        if (networkMode === 'none') {
            throw new Error('Backend-per-tenant routing requires the isolated tenant bridge so its ingress relay can reach the backend.');
        }
        const directEgressNetwork = this.tenantDirectEgressNetworkFor(networkMode, ownerLogin);
        const tenantEgressNetwork = networkMode === 'none' ? undefined : this.tenantDirectEgressNetworkNameFor(ownerLogin);
        const ingressNetwork = this.backendIngressNetworkNameForTenant(ownerLogin);
        // The three tenant networks are independent bridges. Run them in parallel and wait for
        // all three to settle so a failure never leaves an unhandled rejection or half-finished
        // createNetwork racing with the next wake retry. `tenantRunscExtraHosts` reads the egress
        // proxy IP attached by `ensureTenantNetwork`, so it stays chained after it.
        const [tenantNetworkResult, directEgressResult, ingressResult] = await Promise.allSettled([
            this.ensureTenantNetwork(docker, networkMode, ownerLogin).then(
                () => this.tenantRunscExtraHosts(docker, networkMode, ownerLogin),
            ),
            directEgressNetwork
                ? this.ensureTenantDirectEgressNetwork(docker, directEgressNetwork, ownerLogin)
                : Promise.resolve(),
            this.ensureTenantIngressNetwork(docker, ingressNetwork, ownerLogin),
        ]);
        if (tenantNetworkResult.status === 'rejected') {
            throw tenantNetworkResult.reason;
        }
        if (directEgressResult.status === 'rejected') {
            throw directEgressResult.reason;
        }
        if (ingressResult.status === 'rejected') {
            throw ingressResult.reason;
        }
        const extraHosts = tenantNetworkResult.value;
        const tenantDataRoot = this.normalizeHostPath(resolveQaapTenantUserRoot(ownerLogin));
        const theiaHome = path.join(tenantDataRoot, 'theia-home');
        const publishHostIp = this.dockerPublishHostIp(node.config);
        const dockerTenantDataRoot = this.dockerMountSource(tenantDataRoot, 'tenant-config');
        const dockerTheiaHome = this.dockerMountSource(theiaHome, 'tenant-config');
        for (const root of [...Object.values(mounts), tenantDataRoot, theiaHome]) {
            fs.mkdirSync(root, { recursive: true });
        }
        const secret = this.tenantBackendSecret(ownerLogin);
        const containerOptions = (): Dockerode.ContainerCreateOptions => this.tenantBackendContainerOptions({
            ownerLogin, name, secret, segment: expectedSegment, dockerMounts, dockerTenantDataRoot, dockerTheiaHome, networkMode, directEgressNetwork, extraHosts,
        });
        wake.mark('prepare');
        const containerPhaseStart = Date.now();
        const runTimed = async <T>(phase: 'container' | 'relay', fn: () => Promise<T>): Promise<T> => {
            const startedAt = Date.now();
            try {
                return await fn();
            } finally {
                wake.record(phase, Date.now() - startedAt);
            }
        };
        const verifyBackendInspect = (candidate: Dockerode.ContainerInspectInfo): Dockerode.ContainerInspectInfo => {
            if (!candidate.State.Running || !this.tenantBackendContainerMatches(candidate, ownerLogin, mounts, tenantDataRoot, theiaHome, networkMode, directEgressNetwork, extraHosts)) {
                throw new Error(`Tenant backend ${name} did not start with the required isolated configuration.`);
            }
            return candidate;
        };
        const runBackendAndRelay = async (
            backendWork: () => Promise<Dockerode.ContainerInspectInfo>,
        ): Promise<{ inspect: Dockerode.ContainerInspectInfo; relayInspect: Dockerode.ContainerInspectInfo }> => {
            // The relay only resolves `backendName:4873` lazily per client TCP connection and depends
            // solely on `tenantNetwork` + `ingressNetwork` (already ready after `prepare`), so it can
            // start concurrently with the backend container. Wait for both to settle so a failure in
            // one branch never leaves an unhandled rejection or half-finished create in flight.
            const [backendResult, relayResult] = await Promise.allSettled([
                runTimed('container', backendWork),
                runTimed('relay', () => this.ensureTenantBackendIngressRelay(
                    docker, ownerLogin, name, networkMode, ingressNetwork, publishHostIp,
                )),
            ]);
            wake.resetMark();
            if (backendResult.status === 'rejected') {
                throw backendResult.reason;
            }
            if (relayResult.status === 'rejected') {
                throw relayResult.reason;
            }
            return { inspect: backendResult.value, relayInspect: relayResult.value };
        };
        const createAndStartBackend = async (): Promise<Dockerode.ContainerInspectInfo> => {
            wake.action = 'created';
            const created = await docker.createContainer(containerOptions());
            if (directEgressNetwork) {
                // Keep the internal tenant bridge for backend/worker/relay traffic and add the
                // tenant-only non-internal bridge for the container's default outbound route.
                await docker.getNetwork(directEgressNetwork).connect({ Container: name });
            }
            await created.start();
            return verifyBackendInspect(await created.inspect());
        };
        let existingContainer: Dockerode.Container | undefined;
        let existingInspect: Dockerode.ContainerInspectInfo | undefined;
        try {
            existingContainer = docker.getContainer(name);
            existingInspect = await existingContainer.inspect();
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
            existingContainer = undefined;
            existingInspect = undefined;
        }
        let backendWork: () => Promise<Dockerode.ContainerInspectInfo>;
        if (!existingContainer || !existingInspect) {
            backendWork = createAndStartBackend;
        } else {
            const container = existingContainer;
            let inspect = existingInspect;
            let needsUnpause = Boolean(inspect.State.Paused && this.isManagedTenantBackendFor(inspect, ownerLogin));
            if (needsUnpause) {
                // The reaper froze this idle backend: thawing keeps its warm process (no backend boot).
                wake.action = 'resumed';
            }
            if (needsUnpause && options.keepServingStaleImage) {
                // A backend that may be kept is judged while it runs, so it is thawed before the decision below.
                // With keep-serving off the thaw waits for `backendWork`, as on master.
                await container.unpause();
                inspect = await container.inspect();
                needsUnpause = false;
            }
            inspect = await this.syncTenantResourceLimits(docker, name, inspect, ownerLogin);
            if (tenantEgressNetwork) {
                if (directEgressNetwork
                    && !this.tenantBackendContainerMatches(inspect, ownerLogin, mounts, tenantDataRoot, theiaHome, networkMode, directEgressNetwork)
                    && this.tenantBackendContainerMatches(inspect, ownerLogin, mounts, tenantDataRoot, theiaHome, networkMode)) {
                    // Upgrade a valid pre-egress backend in place so deploy-time routing changes do
                    // not interrupt an active agent turn.
                    await docker.getNetwork(directEgressNetwork).connect({ Container: name });
                    inspect = await container.inspect();
                } else if (!directEgressNetwork
                    && this.tenantContainerHasExpectedNetworks(inspect, networkMode, tenantEgressNetwork)
                    && this.isManagedTenantBackendFor(inspect, ownerLogin)) {
                    // Remove the direct route immediately when an allowlist proxy is enabled, even
                    // if a busy backend must continue running with its prior environment for now.
                    await docker.getNetwork(tenantEgressNetwork).disconnect({ Container: name, Force: true });
                    inspect = await container.inspect();
                }
            }
            if (!this.tenantBackendContainerMatches(inspect, ownerLogin, mounts, tenantDataRoot, theiaHome, networkMode, directEgressNetwork, extraHosts)
                || !(await this.runsCurrentTenantImage(docker, inspect))) {
                if (!this.isManagedTenantBackendFor(inspect, ownerLogin)) {
                    throw new Error(`Tenant backend ${name} has an unexpected security or mount configuration; refusing to reuse it.`);
                }
                // Tenant backends are disposable data-plane containers: all user data lives in
                // the bind-mounted tenant roots above. Recreate a managed backend when the
                // serving image or hardening contract changed after a control-plane deploy.
                // Unlabelled or differently-owned containers still fail closed below.
                // Never recreate under a running agent turn: a deploy would otherwise kill it. Keep
                // serving the old backend and let the reaper retry once the turns have finished.
                const runningTarget = inspect.State.Running && !inspect.State.Paused
                    ? await this.inspectTenantBackendIngressRelayTarget(
                        docker, inspect.Id, name, node.config, ownerLogin, networkMode, ingressNetwork, publishHostIp,
                    )
                    : undefined;
                const busy = runningTarget ? await this.fetchTenantBusyStatus(runningTarget) : undefined;
                // Keep serving decision, before anything is removed, recreated or relayed. A kept backend
                // answers with its own container and relay; the relay and the create phase never start for it.
                if (options.keepServingStaleImage && runningTarget && busy
                    && this.tenantBackendContainerMatches(inspect, ownerLogin, mounts, tenantDataRoot, theiaHome, networkMode,
                        directEgressNetwork, extraHosts, inspect.Config.Image)
                    && this.tenantBackendIsolationMatches(inspect)
                    && (inspect.Config.Labels ?? {})[QAAP_TENANT_BACKEND_SPEC_LABEL] === containerOptions().Labels?.[QAAP_TENANT_BACKEND_SPEC_LABEL]
                    && await this.keepsServingStaleImage(docker, inspect, ownerLogin, runningTarget)) {
                    wake.action = 'kept';
                    // The decision above is the container phase; the backend was already answering, so `ready` is zero.
                    wake.record('container', Date.now() - containerPhaseStart);
                    wake.resetMark();
                    wake.mark('ready');
                    return runningTarget;
                }
                // A runtime migration waits for running turns only until its deadline: `busy` is what the tenant's
                // own backend reports, so otherwise a tenant could stay out of gVisor for as long as it liked.
                // A user-requested update ("Update now") skips the wait on purpose: the user accepted the interruption.
                if (options.interruptRunningTurns) {
                    console.warn(`[qaap-docker] Recreating stale tenant backend ${name} for ${ownerLogin} on user request `
                        + `(interrupting ${busy?.runningTasks ?? 0} agent turn(s)).`);
                } else if (runningTarget && busy?.busy && !this.tenantRuntimeMigrationIsOverdue(inspect, ownerLogin)
                    && this.staleImageLevelOf(ownerLogin) !== 'capped') {
                    console.warn(`[qaap-docker] Deferring recreation of stale tenant backend ${name} for ${ownerLogin}: `
                        + `${busy.runningTasks} agent turn(s) running.`);
                    this.deferredTenantBackendRecreations.add(ownerLogin.trim().toLowerCase());
                    wake.action = 'deferred';
                    wake.mark('container');
                    await this.waitForTenantBackendReady(runningTarget);
                    wake.mark('ready');
                    return runningTarget;
                }
                if (!options.interruptRunningTurns) {
                    console.warn(`[qaap-docker] Recreating stale tenant backend ${name} for ${ownerLogin}.`);
                }
                if (busy?.busy && this.staleImageLevelOf(ownerLogin) === 'capped') {
                    console.warn(`[qaap-docker] Stale tenant backend ${name} is past the absolute cap: cutting ${busy.runningTasks} agent turn(s).`);
                }
                // Remove relay and stale backend sequentially before launching the parallel
                // replacement so the new relay never races with `removeTenantBackendIngressRelay`.
                await this.removeTenantBackendIngressRelay(docker, ownerLogin);
                await container.remove({ force: true });
                backendWork = createAndStartBackend;
            } else if (!inspect.State.Running) {
                wake.action = 'started';
                backendWork = async () => {
                    try {
                        await container.start();
                    } catch (startError) {
                        // 304: the on-failure restart policy brought it up between inspect and start.
                        if (!this.isDockerAlreadyStopped(startError)) {
                            throw startError;
                        }
                    }
                    return verifyBackendInspect(await container.inspect());
                };
            } else if (needsUnpause) {
                backendWork = async () => {
                    await container.unpause();
                    return verifyBackendInspect(await container.inspect());
                };
            } else {
                if (wake.action !== 'resumed') {
                    wake.action = 'running';
                }
                const validatedInspect = inspect;
                backendWork = async () => verifyBackendInspect(validatedInspect);
            }
        }
        wake.record('container', Date.now() - containerPhaseStart);
        const { inspect, relayInspect } = await runBackendAndRelay(backendWork);
        const target = this.tenantBackendTargetFromIngressRelayInspect(relayInspect, inspect.Id, name, node.config, ownerLogin);
        if (!target) {
            throw new Error(`Tenant ingress relay for ${name} has no published port on ${publishHostIp}.`);
        }
        await this.waitForTenantBackendReady(target);
        wake.mark('ready');
        // It runs the serving image now, recreated or not (a rollback can end on the image it already had).
        this.keptBackendImages.delete(ownerLogin.trim().toLowerCase());
        const record = this.runtimeStore?.get(ownerLogin);
        if (record?.staleImageSince) {
            this.runtimeStore?.setState(ownerLogin, record.state, { staleImageSince: undefined });
        }
        return target;
    }

    /**
     * Everything a tenant backend is created with. The label carries a keyed hash of all of it but the image, plus the
     * protocol of this build, so {@link keepsServingStaleImage} sees any difference, a removed setting included.
     */
    protected tenantBackendContainerOptions(context: QaapTenantBackendContainerContext): Dockerode.ContainerCreateOptions {
        const { ownerLogin, name, secret, segment, dockerMounts, dockerTenantDataRoot, dockerTheiaHome, networkMode, directEgressNetwork, extraHosts } = context;
        const env = [
            'NODE_ENV=development',
            'QAAP_CLOUD_MODE=local',
            'QAAP_SKIP_AUTH=false',
            'QAAP_AGENT_UID_PER_USER=0',
            'QAAP_AGENT_UID=1001',
            'QAAP_AGENT_GID=1001',
            ...this.tenantBackendAgentDropEnv(ownerLogin),
            `QAAP_REPOS_ROOT=${TENANT_BACKEND_REPOS_ROOT}`,
            `QAAP_TENANT_CONFIG_ROOT=${TENANT_BACKEND_QAAP_HOME_MOUNT}`,
            'QAAP_TENANT_BACKEND_MODE=1',
            `QAAP_TENANT_BACKEND_SECRET=${secret}`,
            `QAAP_TENANT_LOGIN=${this.tenantBackendIdentityLogin(ownerLogin)}`,
            `QAAP_SQLITE_STORE_PATH=${TENANT_BACKEND_SQLITE_STORE_PATH}`,
            // Agent processes use the image's private non-root HOME and put package caches and
            // harness databases on this tenant's disk-backed config mount.
            `${QAAP_TENANT_AGENT_STORAGE_ROOT_ENV}=${this.getTenantBackendAgentStorageRoot()}`,
            `HOME=${TENANT_BACKEND_QAAP_HOME_MOUNT.replace('/.qaap', '')}`,
            'USER=theia',
            'LOGNAME=theia',
            ...Object.entries(this.tenantEgressProxyEnv()).map(([key, value]) => `${key}=${value}`),
            'HOST=0.0.0.0',
            `PORT=${TENANT_BACKEND_PORT}`,
            'SHELL=/bin/bash',
            'THEIA_SHELL=/bin/bash',
            'THEIA_PLUGINS_DIR=/app/plugins',
            'QAAP_SYSTEM_SKILLS_DIR=/opt/qaap/system-skills',
            ...this.tenantBackendPublicUrlEnv(),
            ...this.tenantBackendTaskSandboxEnv(),
            ...this.tenantBackendDelegationEnv(),
            ...this.tenantBackendPreviewToolsEnv(),
            ...this.tenantBackendHarnessAcpEnv(),
            ...this.tenantBackendExternalTaskEnv(),
            ...this.tenantBackendPrAutofixEnv(),
            ...this.tenantBackendPluginsEnv(),
            ...this.tenantBackendCloudHandoffEnv(),
            ...this.tenantBackendLimitsEnv(),
            ...this.tenantBackendSecretsEnv(),
        ];
        const repoMount =`${dockerMounts.reposRoot}:${TENANT_BACKEND_REPOS_MOUNT}/${segment}:rw`;
        const worktreeMount = `${dockerMounts.worktreesRoot}:${TENANT_BACKEND_WORKTREES_MOUNT}/${segment}:rw`;
        const parallelMount = `${dockerMounts.parallelRoot}:${TENANT_BACKEND_PARALLEL_MOUNT}/${segment}:rw`;
        const options: Dockerode.ContainerCreateOptions = {
            name,
            Image: this.getTenantImage(),
            User: this.getTenantContainerUser(),
            // Keep Node's cwd in the immutable application tree. The tenant repo is exposed
            // through QAAP_REPOS_ROOT and must never replace the image's application cwd.
            WorkingDir: '/app/examples/browser',
            Cmd: [
                'node',
                tenantBackendEntry(),
                '--hostname=0.0.0.0',
                `--port=${TENANT_BACKEND_PORT}`,
                '--no-cluster',
                '--plugins=local-dir:/app/plugins',
                '--ovsx-router-config=/app/examples/ovsx-router-config.json',
            ],
            Env: env,
            ExposedPorts: { [`${TENANT_BACKEND_PORT}/tcp`]: {} },
            Labels: {
                'com.qaap.managed': 'true',
                ...qaapDockerNamespaceLabels(),
                'com.qaap.tenant-backend': 'true',
                'com.qaap.tenant-name': name,
                'com.qaap.tenant-login': ownerLogin.toLowerCase(),
            },
            HostConfig: {
                LogConfig: resolveQaapDockerLogConfig(),
                // The backend (node) would otherwise be PID 1 and never reap orphaned
                // grandchildren such as OOM-killed `next-server` processes; each zombie
                // counts against PidsLimit. Same contract as `init: true` in docker-compose.yml.
                Init: true,
                Binds: [
                    repoMount,
                    worktreeMount,
                    parallelMount,
                    `${dockerTenantDataRoot}:${TENANT_BACKEND_QAAP_HOME_MOUNT}:rw`,
                    `${dockerTheiaHome}:${TENANT_BACKEND_THEIA_HOME_MOUNT}:rw`,
                ],
                Memory: this.getTenantMemoryLimitFor(ownerLogin),
                MemorySwap: this.getTenantMemoryLimitFor(ownerLogin),
                NanoCpus: this.getTenantCpuLimitFor(ownerLogin),
                PidsLimit: this.getTenantPidsLimitFor(ownerLogin),
                SecurityOpt: ['no-new-privileges:true'],
                CapDrop: ['ALL'],
                // The backend needs only credential switching so setpriv can drop each agent
                // child to uid 1001. The rootless user namespace and no-new-privileges keep
                // those children unprivileged after the drop.
                CapAdd: ['SETUID', 'SETGID'],
                ReadonlyRootfs: true,
                Tmpfs: {
                    '/tmp': this.getTenantTmpfsOptions(),
                    [TENANT_BACKEND_LOGS_MOUNT]: TENANT_BACKEND_LOGS_TMPFS_OPTIONS,
                },
                NetworkMode: networkMode,
                // Restart a backend that crashed (OOM, node exit) on its own. Create-time only: not part of
                // tenantBackendContainerMatches, so live containers are never recreated over this setting.
                RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
                AutoRemove: false,
                ...this.tenantRuntimeHostConfig(ownerLogin, extraHosts),
                ...this.getTenantRuntime(ownerLogin) === 'runsc' ? { GroupAdd: [String(QAAP_TENANT_AGENT_GID)] } : {},
            },
        };
        // Only read (and label with) when keep-serving is on: with it off a backend is created exactly as on master.
        const fingerprint = QaapTenantBackendContract.isKeepServingEnabled() ? QaapTenantBackendContract.fingerprint() : undefined;
        if (fingerprint) {
            const withoutImage = { ...options, Image: undefined };
            options.Labels![QAAP_TENANT_BACKEND_SPEC_LABEL] = crypto.createHmac('sha256', secret)
                .update(JSON.stringify([fingerprint, directEgressNetwork ?? '', withoutImage])).digest('hex');
        }
        return options;
    }

    /** The opt-in stale-image handoff uses canonical store keys; preserve master spelling while it is off. */
    protected tenantBackendIdentityLogin(ownerLogin: string): string {
        return QaapTenantBackendContract.isKeepServingEnabled() ? canonicalQaapTenantLogin(ownerLogin) : ownerLogin;
    }

    /**
     * Whether a running, answering backend that differs from the expected one only in its image may go on serving
     * the user who just reconnected after a deploy. The refresher replaces it once the user is quiet, or when
     * {@link QaapTenantBackendContract.keepServingMaxMs} is used up. Anything uncertain answers no, which
     * recreates it at once. The caller has already compared everything the backend was created with.
     */
    protected async keepsServingStaleImage(
        docker: Dockerode, inspect: Dockerode.ContainerInspectInfo, ownerLogin: string, target: QaapTenantBackendTarget,
    ): Promise<boolean> {
        const record = this.runtimeStore?.get(ownerLogin);
        if (!this.runtimeStore || !record || !QaapTenantBackendContract.fingerprint() || QaapTenantBackendContract.isOverdue(record.staleImageSince)) {
            return false;
        }
        try {
            // Forward only: after a rollback the running image is the newer one, and it is the one being withdrawn.
            const [running, serving] = await Promise.all([docker.getImage(inspect.Image).inspect(), docker.getImage(this.getTenantImage()).inspect()]);
            if (!(Date.parse(serving.Created) > Date.parse(running.Created))) {
                return false;
            }
        } catch {
            return false;
        }
        // Once, without waiting: a backend too slow to answer its health would lock its user out.
        if (await this.tenantBackendReadyFailure(target)) {
            return false;
        }
        this.keptBackendImages.set(ownerLogin.trim().toLowerCase(), inspect.Image);
        if (!record.staleImageSince) {
            this.runtimeStore.setState(ownerLogin, record.state, { staleImageSince: new Date().toISOString() });
        }
        console.info(`[qaap-docker] tenant backend for ${ownerLogin} keeps serving its previous image; it is replaced when the user is quiet.`);
        return true;
    }

    protected tenantBackendTargetFromIngressRelayInspect(
        inspect: Dockerode.ContainerInspectInfo,
        backendContainerId: string,
        backendName: string,
        config: QaapDockerNodeConfig,
        ownerLogin: string,
    ): QaapTenantBackendTarget | undefined {
        const publishHostIp = this.dockerPublishHostIp(config);
        const ports = (inspect.NetworkSettings?.Ports as Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | undefined)?.[`${TENANT_BACKEND_PORT}/tcp`];
        const hostPort = Number.parseInt(ports?.find(entry => entry.HostIp === publishHostIp)?.HostPort ?? '', 10);
        if (!Number.isInteger(hostPort) || hostPort <= 0) {
            return undefined;
        }
        return { containerId: backendContainerId, containerName: backendName, host: this.dockerAdvertiseHost(config), port: hostPort, tenantLogin: ownerLogin };
    }

    protected tenantBackendIngressRelayCommand(backendName: string): string[] {
        // Reuse the already-pinned tenant serving image and its Node runtime. The relay has no
        // mounts or tenant credentials and forwards a single TCP port to this tenant's backend.
        const script = `const net = require('node:net'); const server = net.createServer(client => { const upstream = net.connect(${TENANT_BACKEND_PORT}, ${JSON.stringify(backendName)}); client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy()); client.pipe(upstream); upstream.pipe(client); }); server.listen(${TENANT_BACKEND_PORT}, '0.0.0.0');`;
        return ['node', '-e', script];
    }

    protected async inspectTenantBackendIngressRelayTarget(
        docker: Dockerode,
        backendContainerId: string,
        backendName: string,
        config: QaapDockerNodeConfig,
        ownerLogin: string,
        tenantNetwork: string,
        ingressNetwork: string,
        publishHostIp: string,
    ): Promise<QaapTenantBackendTarget | undefined> {
        try {
            const relayName = this.backendIngressRelayNameForTenant(ownerLogin);
            const inspect = await docker.getContainer(relayName).inspect();
            if (!inspect.State.Running
                // A stale but correctly-scoped relay is still needed to probe whether the old
                // backend is serving an active turn before replacing it during a deploy.
                || !this.tenantBackendIngressRelayMatches(inspect, ownerLogin, backendName, tenantNetwork, ingressNetwork, publishHostIp, false)) {
                return undefined;
            }
            return this.tenantBackendTargetFromIngressRelayInspect(inspect, backendContainerId, backendName, config, ownerLogin);
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
            return undefined;
        }
    }

    protected async ensureTenantBackendIngressRelay(
        docker: Dockerode,
        ownerLogin: string,
        backendName: string,
        tenantNetwork: string,
        ingressNetwork: string,
        publishHostIp: string,
    ): Promise<Dockerode.ContainerInspectInfo> {
        const relayName = this.backendIngressRelayNameForTenant(ownerLogin);
        let container: Dockerode.Container | undefined;
        let inspect: Dockerode.ContainerInspectInfo | undefined;
        try {
            container = docker.getContainer(relayName);
            inspect = await container.inspect();
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }

        if (inspect && container) {
            const owned = this.isManagedTenantBackendIngressRelayFor(inspect, ownerLogin);
            const matches = owned
                && this.tenantBackendIngressRelayMatches(inspect, ownerLogin, backendName, tenantNetwork, ingressNetwork, publishHostIp)
                && await this.runsCurrentTenantImage(docker, inspect);
            if (!matches) {
                if (!owned) {
                    throw new Error(`Tenant ingress relay ${relayName} has an unexpected image, network, or security configuration.`);
                }
                console.warn(`[qaap-docker] Recreating stale tenant ingress relay ${relayName}.`);
                await container.remove({ force: true });
                container = undefined;
                inspect = undefined;
            }
        }

        if (inspect && container) {
            if (!inspect.State.Running) {
                await container.start();
            }
        } else {
            container = await docker.createContainer({
                name: relayName,
                Image: this.getTenantImage(),
                User: this.getTenantContainerUser(),
                WorkingDir: '/app',
                Cmd: this.tenantBackendIngressRelayCommand(backendName),
                // The inherited image HEALTHCHECK requests /qaap/api/health on :4873, i.e. through this
                // relay to the backend. While the reaper keeps that backend paused the request never
                // answers, and in the rootless daemon the timed-out probes were not killed: each one
                // kept a node process (~8 threads) until the relay hit its PidsLimit (61/64, Oct 2026)
                // and Docker could not even exec the next check. The backend has its own health.
                Healthcheck: { Test: ['NONE'] },
                ExposedPorts: { [`${TENANT_BACKEND_PORT}/tcp`]: {} },
                Labels: {
                    'com.qaap.managed': 'true',
                    ...qaapDockerNamespaceLabels(),
                    'com.qaap.tenant-backend-ingress-relay': 'true',
                    'com.qaap.tenant-name': relayName,
                    'com.qaap.tenant-login': ownerLogin.toLowerCase(),
                    'com.qaap.tenant-backend-name': backendName,
                },
                HostConfig: {
                    LogConfig: resolveQaapDockerLogConfig(),
                    Init: true,
                    PortBindings: {
                        [`${TENANT_BACKEND_PORT}/tcp`]: [{ HostIp: publishHostIp, HostPort: '' }],
                    },
                    Memory: this.getTenantBackendIngressRelayMemoryLimit(),
                    NanoCpus: this.getTenantBackendIngressRelayCpuLimit(),
                    PidsLimit: this.getTenantBackendIngressRelayPidsLimit(),
                    SecurityOpt: ['no-new-privileges:true'],
                    CapDrop: ['ALL'],
                    ReadonlyRootfs: true,
                    Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
                    // Docker must publish on the non-internal ingress network when the relay starts.
                    // Connect the internal tenant network before start so this is its only other
                    // interface and its fixed forward destination resolves by Docker DNS.
                    NetworkMode: ingressNetwork,
                    AutoRemove: false,
                },
            });
            await docker.getNetwork(tenantNetwork).connect({ Container: relayName });
            await container.start();
        }

        inspect = await container.inspect();
        if (!inspect.State.Running
            || !this.tenantBackendIngressRelayMatches(inspect, ownerLogin, backendName, tenantNetwork, ingressNetwork, publishHostIp)) {
            throw new Error(`Tenant ingress relay ${relayName} did not start with the required isolated configuration.`);
        }
        return inspect;
    }

    protected isManagedTenantBackendIngressRelayFor(inspect: Dockerode.ContainerInspectInfo, ownerLogin: string): boolean {
        const labels = (inspect as Dockerode.ContainerInspectInfo & {
            Config?: { Labels?: Record<string, string> };
        }).Config?.Labels ?? {};
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-backend-ingress-relay'] === 'true'
            && labels['com.qaap.tenant-login'] === ownerLogin.toLowerCase();
    }

    protected async removeTenantBackendIngressRelay(docker: Dockerode, ownerLogin: string): Promise<void> {
        const relayName = this.backendIngressRelayNameForTenant(ownerLogin);
        try {
            const container = docker.getContainer(relayName);
            const inspect = await container.inspect();
            if (!this.isManagedTenantBackendIngressRelayFor(inspect, ownerLogin)) {
                throw new Error(`Tenant ingress relay ${relayName} is not managed for ${ownerLogin}; refusing to remove it.`);
            }
            await container.remove({ force: true });
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }
    }

    protected tenantBackendIngressRelayMatches(
        inspect: Dockerode.ContainerInspectInfo,
        ownerLogin: string,
        backendName: string,
        tenantNetwork: string,
        ingressNetwork: string,
        publishHostIp: string,
        requireCurrentImage: boolean = true,
    ): boolean {
        const raw = inspect as Dockerode.ContainerInspectInfo & {
            Config?: { User?: string; Image?: string; Cmd?: string[]; WorkingDir?: string; Labels?: Record<string, string>; ExposedPorts?: Record<string, unknown> };
            HostConfig?: {
                Init?: boolean;
                Memory?: number;
                NanoCpus?: number;
                PidsLimit?: number | null;
                SecurityOpt?: string[];
                CapDrop?: string[];
                CapAdd?: string[];
                ReadonlyRootfs?: boolean;
                Tmpfs?: Record<string, string>;
                NetworkMode?: string;
                Binds?: string[] | null;
                PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
                PublishAllPorts?: boolean;
                AutoRemove?: boolean;
                Privileged?: boolean;
                PidMode?: string;
                IpcMode?: string;
            };
            NetworkSettings?: {
                Networks?: Record<string, unknown>;
                Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
            };
            Mounts?: Array<unknown>;
        };
        const labels = raw.Config?.Labels ?? {};
        const host = raw.HostConfig ?? {};
        const boundPorts = raw.NetworkSettings?.Ports?.[`${TENANT_BACKEND_PORT}/tcp`];
        const bindings = host.PortBindings?.[`${TENANT_BACKEND_PORT}/tcp`];
        const networks = raw.NetworkSettings?.Networks ?? {};
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-backend-ingress-relay'] === 'true'
            && labels['com.qaap.tenant-name'] === this.backendIngressRelayNameForTenant(ownerLogin)
            && labels['com.qaap.tenant-login'] === ownerLogin.toLowerCase()
            && labels['com.qaap.tenant-backend-name'] === backendName
            && raw.Config?.User === this.getTenantContainerUser()
            && (!requireCurrentImage || raw.Config?.Image === this.getTenantImage())
            && raw.Config?.WorkingDir === '/app'
            && raw.Config?.Cmd?.join('\u0000') === this.tenantBackendIngressRelayCommand(backendName).join('\u0000')
            && Object.keys(raw.Config?.ExposedPorts ?? {}).length === 1
            && raw.Config?.ExposedPorts?.[`${TENANT_BACKEND_PORT}/tcp`] !== undefined
            && raw.Mounts?.length === 0
            && (host.Binds?.length ?? 0) === 0
            && host.Init === true
            && host.Memory === this.getTenantBackendIngressRelayMemoryLimit()
            && host.NanoCpus === this.getTenantBackendIngressRelayCpuLimit()
            && host.PidsLimit === this.getTenantBackendIngressRelayPidsLimit()
            && host.SecurityOpt?.includes('no-new-privileges:true') === true
            && host.CapDrop?.includes('ALL') === true
            && (host.CapAdd?.length ?? 0) === 0
            && host.ReadonlyRootfs === true
            && host.Tmpfs?.['/tmp'] === 'rw,noexec,nosuid,nodev,size=16m'
            && host.Privileged !== true
            && (!host.PidMode || host.PidMode === 'private')
            && (!host.IpcMode || host.IpcMode === 'private')
            && host.NetworkMode === ingressNetwork
            && host.PublishAllPorts !== true
            && host.AutoRemove !== true
            && Object.keys(host.PortBindings ?? {}).length === 1
            && bindings?.length === 1
            && bindings[0]?.HostIp === publishHostIp
            && bindings[0]?.HostPort === ''
            && boundPorts?.length === 1
            && boundPorts[0]?.HostIp === publishHostIp
            && Number.parseInt(boundPorts[0]?.HostPort ?? '', 10) > 0
            && Object.keys(raw.NetworkSettings?.Ports ?? {}).length === 1
            && Object.keys(networks).length === 2
            && networks[tenantNetwork] !== undefined
            && networks[ingressNetwork] !== undefined;
    }

    /**
     * Ask a tenant backend whether agent turns are in flight there. Those turns hold their activity
     * lease inside the tenant container, so the control-plane reaper cannot see them otherwise.
     * `undefined` means the backend could not be asked (not running, unreachable, older image).
     */
    async probeTenantBackendBusy(ownerLogin: string, timeoutMs?: number): Promise<QaapTenantBusyStatus | undefined> {
        if (!this.isBackendPerTenantEnabled() || !ownerLogin.trim()) {
            return undefined;
        }
        const target = this.getTenantBackendTarget(ownerLogin) ?? await this.inspectRunningTenantBackendTarget(ownerLogin);
        return target ? this.fetchTenantBusyStatus(target, timeoutMs) : undefined;
    }

    /**
     * Stale backends kept alive because a turn was running (see `createOrValidateTenantBackend`).
     * Once idle, forget the cached target so the next request recreates them on the current image.
     */
    async retryDeferredTenantBackendRecreations(): Promise<void> {
        for (const tenant of [...this.deferredTenantBackendRecreations]) {
            const status = await this.probeTenantBackendBusy(tenant);
            if (status?.busy) {
                continue;
            }
            this.deferredTenantBackendRecreations.delete(tenant);
            this.invalidateTenantBackendTarget(tenant);
            console.info(`[qaap-docker] tenant backend for ${tenant} is idle; it will be recreated on its next request.`);
        }
    }

    /**
     * Enforces the selected runtime on containers nobody is asking for. Ensuring a tenant only happens on demand and a
     * ready backend is served from a cached target, so without this a selected tenant could keep running on runc.
     * Workers are disposable; a backend and its sandboxes wait for running turns until the migration deadline.
     */
    async reconcileTenantRuntimes(): Promise<void> {
        if (!isQaapRunscConfigured(process.env)) {
            return;
        }
        const nodes = new Map(this.getDockerNodeClients().map(node => [node.config.id, node]));
        const stale = new Set<string>();
        for (const managed of await this.listManagedTenantContainers()) {
            const node = managed.nodeId ? nodes.get(managed.nodeId) : undefined;
            if (!node) {
                continue;
            }
            try {
                const container = node.docker.getContainer(managed.containerName);
                const inspect = await container.inspect();
                if (!this.tenantRuntimeIsStale(inspect, managed.tenantLogin)) {
                    continue;
                }
                stale.add(managed.tenantLogin ?? '');
                if (managed.kind === 'worker') {
                    console.warn(`[qaap-docker] Removing tenant worker ${managed.containerName}: it does not run the selected runtime.`);
                    await container.remove({ force: true });
                    continue;
                }
                const login = managed.tenantLogin ?? '';
                const busy = managed.running && !managed.paused ? await this.probeTenantBackendBusy(login) : undefined;
                if (busy?.busy && !this.tenantRuntimeMigrationIsOverdue(inspect, login)) {
                    this.deferredTenantBackendRecreations.add(login);
                    continue;
                }
                console.warn(`[qaap-docker] Removing tenant backend ${managed.containerName}: it does not run the selected runtime.`);
                await this.removeTenantBackendIngressRelay(node.docker, login);
                await container.remove({ force: true });
                this.invalidateTenantBackendTarget(login);
                this.deferredTenantBackendRecreations.delete(login);
            } catch (error) {
                console.warn(`[qaap-docker] Could not reconcile the runtime of ${managed.containerName}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        await this.reconcileTaskSandboxRuntimes(stale);
        for (const login of [...this.runtimeMigrationSeenAt.keys()]) {
            if (!stale.has(login)) {
                this.runtimeMigrationSeenAt.delete(login);
            }
        }
    }

    protected async reconcileTaskSandboxRuntimes(stale: Set<string>): Promise<void> {
        for (const sandbox of await this.listTaskSandboxContainers()) {
            try {
                const docker = await this.getDocker(sandbox.tenantLogin);
                const container = docker.getContainer(sandbox.name);
                const inspect = await container.inspect();
                if (!this.tenantRuntimeIsStale(inspect, sandbox.tenantLogin)) {
                    continue;
                }
                stale.add(sandbox.tenantLogin);
                const busy = await this.probeTenantBackendBusy(sandbox.tenantLogin);
                if (!busy?.busy || this.tenantRuntimeMigrationIsOverdue(inspect, sandbox.tenantLogin)) {
                    console.warn(`[qaap-docker] Removing task sandbox ${sandbox.name}: it does not run the selected runtime.`);
                    await container.remove({ force: true });
                }
            } catch (error) {
                console.warn(`[qaap-docker] Could not reconcile the runtime of ${sandbox.name}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    protected tenantRuntimeIsStale(inspect: Dockerode.ContainerInspectInfo, ownerLogin: string | undefined): boolean {
        const runtime = (inspect as Dockerode.ContainerInspectInfo & { HostConfig?: { Runtime?: string } }).HostConfig?.Runtime;
        return (runtime === QAAP_RUNSC_RUNTIME_NAME) !== (this.getTenantRuntime(ownerLogin) === 'runsc');
    }

    /** How far the tenant's backend has served an older image (point 1): `none`, `overdue` or `capped`. */
    protected staleImageLevelOf(ownerLogin: string, now = Date.now()): QaapStaleImageLevel {
        // With the switch off the runtime store is not read at all, as on master.
        if (!QaapTenantBackendContract.isKeepServingEnabled()) {
            return 'none';
        }
        return QaapTenantBackendContract.staleImageLevel(this.runtimeStore?.get(ownerLogin)?.staleImageSince, now);
    }

    /** Counts one refresh check that got no answer, and returns the count in a row (reset by any answer). */
    protected countUnansweredCheck(key: string): number {
        const count = (this.unansweredChecks.get(key) ?? 0) + 1;
        this.unansweredChecks.set(key, count);
        return count;
    }

    /** True once a tenant has been under the wrong runtime for longer than the grace period. */
    protected tenantRuntimeMigrationIsOverdue(inspect: Dockerode.ContainerInspectInfo, ownerLogin: string): boolean {
        if (!this.tenantRuntimeIsStale(inspect, ownerLogin)) {
            return false;
        }
        const login = ownerLogin.trim().toLowerCase();
        const now = Date.now();
        const seenAt = this.runtimeMigrationSeenAt.get(login) ?? now;
        this.runtimeMigrationSeenAt.set(login, seenAt);
        const raw = process.env.QAAP_TENANT_RUNTIME_MIGRATION_GRACE_MS?.trim();
        const grace = raw && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : RUNTIME_MIGRATION_GRACE_MS;
        return now - seenAt >= grace;
    }

    protected async inspectRunningTenantBackendTarget(ownerLogin: string): Promise<QaapTenantBackendTarget | undefined> {
        try {
            const node = this.dockerNodeForTenant(ownerLogin);
            const docker = await this.getDocker(ownerLogin);
            const name = this.backendContainerNameForTenant(ownerLogin);
            const inspect = await docker.getContainer(name).inspect();
            // A paused backend cannot answer (and runs no turns): probing it would only wait for the timeout.
            if (!inspect.State.Running || inspect.State.Paused || !this.isManagedTenantBackendFor(inspect, ownerLogin)) {
                return undefined;
            }
            const networkMode = this.getTenantNetworkMode(ownerLogin);
            if (networkMode === 'none') {
                return undefined;
            }
            return this.inspectTenantBackendIngressRelayTarget(
                docker,
                inspect.Id,
                name,
                node.config,
                ownerLogin,
                networkMode,
                this.backendIngressNetworkNameForTenant(ownerLogin),
                this.dockerPublishHostIp(node.config),
            );
        } catch {
            return undefined;
        }
    }

    protected fetchTenantBusyStatus(target: QaapTenantBackendTarget, timeoutMs = 5_000): Promise<QaapTenantBusyStatus | undefined> {
        return this.fetchSignedTenantJson(target, `${QAAP_TENANT_RUNTIME_API_PATH}/busy`, timeoutMs)
            .then(body => QaapTenantBusyProbe.parseStatus(body));
    }

    /**
     * Drains a tenant backend's push outbox (pull model). Only a running backend is asked; a paused,
     * stopped or unknown tenant yields `undefined` and is never woken up for this.
     */
    async fetchTenantPushOutbox(ownerLogin: string, timeoutMs: number): Promise<unknown> {
        if (!this.isBackendPerTenantEnabled() || !ownerLogin.trim()) {
            return undefined;
        }
        const target = this.getTenantBackendTarget(ownerLogin) ?? await this.inspectRunningTenantBackendTarget(ownerLogin);
        return target ? this.fetchSignedTenantJson(target, QAAP_TENANT_PUSH_OUTBOX_PATH, timeoutMs) : undefined;
    }

    /** Drains the tenant backend's "Qaap repair" outbox (same signed probe as the push outbox); `undefined` when unreachable. */
    async fetchTenantSelfRepairOutbox(ownerLogin: string, timeoutMs: number): Promise<unknown> {
        if (!this.isBackendPerTenantEnabled() || !ownerLogin.trim()) {
            return undefined;
        }
        const target = this.getTenantBackendTarget(ownerLogin) ?? await this.inspectRunningTenantBackendTarget(ownerLogin);
        return target ? this.fetchSignedTenantJson(target, QAAP_TENANT_SELF_REPAIR_OUTBOX_PATH, timeoutMs) : undefined;
    }

    /** GET a tenant runtime path with the tenant-scoped signed probe; `undefined` on any failure or non-200. */
    protected fetchSignedTenantJson(target: QaapTenantBackendTarget, requestPath: string, timeoutMs: number): Promise<unknown> {
        let secret: string;
        try {
            secret = this.tenantBackendSecret(target.tenantLogin);
        } catch {
            return Promise.resolve(undefined);
        }
        return QaapTenantBackendChannel.getSignedJson(
            target, secret, this.tenantBackendConnectionTokens.get(target.tenantLogin.toLowerCase()), requestPath, timeoutMs,
        );
    }

    protected isManagedTenantBackendFor(
        inspect: Dockerode.ContainerInspectInfo,
        ownerLogin: string,
    ): boolean {
        const raw = inspect as Dockerode.ContainerInspectInfo & {
            Config?: { Labels?: Record<string, string> };
        };
        const labels = raw.Config?.Labels ?? {};
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-backend'] === 'true'
            && labels['com.qaap.tenant-login'] === ownerLogin.toLowerCase();
    }

    /** Default wait for a `runc` tenant backend to boot; real 2-vCPU cold boots can take ~55 s loading modules. */
    static readonly DEFAULT_RUNC_BACKEND_READY_TIMEOUT_MS = 90_000;

    protected resolveTenantBackendReadyTimeoutMs(tenantLogin: string): number {
        const configuredTimeout = Number.parseInt(process.env.QAAP_TENANT_BACKEND_READY_TIMEOUT_MS?.trim() ?? '', 10);
        if (Number.isInteger(configuredTimeout) && configuredTimeout > 0) {
            return configuredTimeout;
        }
        return this.getTenantRuntime(tenantLogin) === 'runsc'
            ? QAAP_RUNSC_BACKEND_READY_TIMEOUT_MS
            : QaapDockerOrchestrator.DEFAULT_RUNC_BACKEND_READY_TIMEOUT_MS;
    }

    /** Do not route the first browser request into a Theia process that is still deploying plugins. */
    protected async waitForTenantBackendReady(target: QaapTenantBackendTarget): Promise<void> {
        const timeoutMs = this.resolveTenantBackendReadyTimeoutMs(target.tenantLogin);
        const deadline = Date.now() + timeoutMs;
        let lastFailure = 'no response';
        while (Date.now() < deadline) {
            const failure = await this.tenantBackendReadyFailure(target);
            if (!failure) {
                return;
            }
            lastFailure = failure;
            await new Promise(resolve => setTimeout(resolve, TENANT_BACKEND_READY_POLL_MS));
        }
        throw new Error(`Tenant backend ${target.containerName} did not become ready within ${timeoutMs}ms (${lastFailure}).`);
    }

    protected requestTenantBackendHealth(target: QaapTenantBackendTarget): Promise<QaapTenantBackendHealthAnswer> {
        return QaapTenantBackendChannel.requestHealth(target, this.tenantBackendConnectionTokens.get(target.tenantLogin.toLowerCase()));
    }

    /** Asks the backend's health once and keeps its connection token and build; `undefined` when it is ready. */
    protected async tenantBackendReadyFailure(target: QaapTenantBackendTarget): Promise<string | undefined> {
        const key = target.tenantLogin.toLowerCase();
        try {
            const health = QaapTenantBackendChannel.parseHealth(await this.requestTenantBackendHealth(target));
            if (health.connectionToken) {
                this.tenantBackendConnectionTokens.set(key, health.connectionToken);
            }
            if (!health.ready) {
                return health.failure ?? 'not ready';
            }
            // Lets the proxy serve the static frontend from the control plane only
            // when both run the same build (see predictTenantBackendBuild).
            if (health.build) {
                this.tenantBackendBuilds.set(key, health.build);
            } else {
                this.tenantBackendBuilds.delete(key);
            }
            return undefined;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    }

    protected tenantBackendContainerMatches(
        inspect: Dockerode.ContainerInspectInfo,
        ownerLogin: string,
        mounts: QaapTenantMountSet,
        tenantDataRoot: string,
        theiaHome: string,
        networkMode: string,
        directEgressNetwork?: string,
        extraHosts?: readonly string[],
        image: string = this.getTenantImage(),
    ): boolean {
        const raw = inspect as Dockerode.ContainerInspectInfo & {
            Config?: { User?: string; Image?: string; Cmd?: string[]; Env?: string[]; WorkingDir?: string; Labels?: Record<string, string> };
            HostConfig?: {
                Memory?: number;
                NanoCpus?: number;
                PidsLimit?: number | null;
                SecurityOpt?: string[];
                CapDrop?: string[];
                CapAdd?: string[];
                ReadonlyRootfs?: boolean;
                Tmpfs?: Record<string, string>;
                NetworkMode?: string;
                Privileged?: boolean;
                PidMode?: string;
                IpcMode?: string;
                PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
                PublishAllPorts?: boolean;
                Runtime?: string;
                CgroupParent?: string;
                ExtraHosts?: string[] | null;
            };
            Mounts?: Array<{ Source?: string; Destination?: string; RW?: boolean }>;
            NetworkSettings?: {
                Networks?: Record<string, unknown>;
                Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
            };
        };
        const expectedMounts = [
            { source: this.dockerMountSource(mounts.reposRoot, 'repos'), destination: `${TENANT_BACKEND_REPOS_MOUNT}/${tenantSegmentKey(ownerLogin)}` },
            { source: this.dockerMountSource(mounts.worktreesRoot, 'worktrees'), destination: `${TENANT_BACKEND_WORKTREES_MOUNT}/${tenantSegmentKey(ownerLogin)}` },
            { source: this.dockerMountSource(mounts.parallelRoot, 'parallel'), destination: `${TENANT_BACKEND_PARALLEL_MOUNT}/${tenantSegmentKey(ownerLogin)}` },
            { source: this.dockerMountSource(tenantDataRoot, 'tenant-config'), destination: TENANT_BACKEND_QAAP_HOME_MOUNT },
            { source: this.dockerMountSource(theiaHome, 'tenant-config'), destination: TENANT_BACKEND_THEIA_HOME_MOUNT },
        ];
        const hostConfig = raw.HostConfig ?? {};
        const labels = raw.Config?.Labels ?? {};
        const env = new Set(raw.Config?.Env ?? []);
        const expectedEnv = [
            'QAAP_CLOUD_MODE=local',
            'QAAP_SKIP_AUTH=false',
            'QAAP_AGENT_UID_PER_USER=0',
            'QAAP_AGENT_UID=1001',
            'QAAP_AGENT_GID=1001',
            ...this.tenantBackendAgentDropEnv(ownerLogin),
            `QAAP_REPOS_ROOT=${TENANT_BACKEND_REPOS_ROOT}`,
            `QAAP_TENANT_CONFIG_ROOT=${TENANT_BACKEND_QAAP_HOME_MOUNT}`,
            'QAAP_TENANT_BACKEND_MODE=1',
            `QAAP_TENANT_BACKEND_SECRET=${this.tenantBackendSecret(ownerLogin)}`,
            `QAAP_TENANT_LOGIN=${this.tenantBackendIdentityLogin(ownerLogin)}`,
            `QAAP_SQLITE_STORE_PATH=${TENANT_BACKEND_SQLITE_STORE_PATH}`,
            `${QAAP_TENANT_AGENT_STORAGE_ROOT_ENV}=${this.getTenantBackendAgentStorageRoot()}`,
            `HOME=${TENANT_BACKEND_QAAP_HOME_MOUNT.replace('/.qaap', '')}`,
            'USER=theia',
            'LOGNAME=theia',
            ...Object.entries(this.tenantEgressProxyEnv()).map(([key, value]) => `${key}=${value}`),
            'HOST=0.0.0.0',
            `PORT=${TENANT_BACKEND_PORT}`,
            'SHELL=/bin/bash',
            'THEIA_SHELL=/bin/bash',
            'THEIA_PLUGINS_DIR=/app/plugins',
            'QAAP_SYSTEM_SKILLS_DIR=/opt/qaap/system-skills',
            ...this.tenantBackendPublicUrlEnv(),
            ...this.tenantBackendTaskSandboxEnv(),
            ...this.tenantBackendDelegationEnv(),
            ...this.tenantBackendPreviewToolsEnv(),
            ...this.tenantBackendHarnessAcpEnv(),
            ...this.tenantBackendExternalTaskEnv(),
            ...this.tenantBackendPrAutofixEnv(),
            ...this.tenantBackendPluginsEnv(),
            ...this.tenantBackendCloudHandoffEnv(),
            ...this.tenantBackendLimitsEnv(),
        ];
        // The backend must not publish its own port: a Docker internal network deliberately reports
        // a null mapping. Only the dedicated ingress relay publishes a host port.
        const ports = raw.NetworkSettings?.Ports?.[`${TENANT_BACKEND_PORT}/tcp`];
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-backend'] === 'true'
            && labels['com.qaap.tenant-login'] === ownerLogin.toLowerCase()
            && raw.Config?.User === this.getTenantContainerUser()
            && raw.Config?.Image === image
            && raw.Config?.WorkingDir === '/app/examples/browser'
            && raw.Config?.Cmd?.join('\u0000') === [
                'node', tenantBackendEntry(), '--hostname=0.0.0.0', `--port=${TENANT_BACKEND_PORT}`,
                '--no-cluster', '--plugins=local-dir:/app/plugins', '--ovsx-router-config=/app/examples/ovsx-router-config.json',
            ].join('\u0000')
            && expectedEnv.every(entry => env.has(entry))
            // Turning the broker off must also recreate backends that still ask for sandboxes.
            && (this.tenantBackendTaskSandboxEnv().length > 0 || ![...env].some(entry => entry.startsWith('QAAP_TASK_SANDBOX=')))
            // And lifting the switch that turned direct sandbox commands off.
            && (!isQaapSandboxDirectExecEnabled() || !env.has(`${QAAP_SANDBOX_DIRECT_EXEC_ENV}=0`))
            // Delegation: turning the flag off (or dropping a limit) must recreate backends still carrying it.
            && this.tenantBackendDelegationEnvIsCurrent(env)
            && this.tenantBackendPreviewToolsEnvIsCurrent(env)
            && this.tenantBackendHarnessAcpEnvIsCurrent(env)
            // Same for GitHub issue tasks: a backend still running the opt-in and intake after the flag went off.
            && (this.tenantBackendExternalTaskEnv().length > 0 || ![...env].some(entry => entry.startsWith('QAAP_EXTERNAL_TASKS_')))
            && (this.tenantBackendPrAutofixEnv().length > 0 || ![...env].some(entry => entry.startsWith('QAAP_PR_AUTOFIX')))
            && this.tenantBackendPluginsEnvIsCurrent(env)
            && (this.tenantBackendCloudHandoffEnv().length > 0 || ![...env].some(entry => entry.startsWith('QAAP_CLOUD_HANDOFF=')))
            && this.tenantContainerHasExpectedNetworks(inspect, networkMode, directEgressNetwork)
            && raw.Mounts?.length === expectedMounts.length
            && expectedMounts.every(expected => raw.Mounts?.some(actual =>
                actual.Destination === expected.destination
                && this.normalizeDockerMountPath(actual.Source ?? '') === this.normalizeDockerMountPath(expected.source)
                && actual.RW === true) === true)
            && hostConfig.Memory === this.getTenantMemoryLimitFor(ownerLogin)
            && hostConfig.NanoCpus === this.getTenantCpuLimitFor(ownerLogin)
            && hostConfig.PidsLimit === this.getTenantPidsLimitFor(ownerLogin)
            && hostConfig.SecurityOpt?.includes('no-new-privileges:true') === true
            && hostConfig.CapDrop?.includes('ALL') === true
            && hostConfig.CapAdd?.includes('SETUID') === true
            && hostConfig.CapAdd?.includes('SETGID') === true
            && (this.getTenantRuntime(ownerLogin) !== 'runsc' || (hostConfig as { GroupAdd?: string[] }).GroupAdd?.includes(String(QAAP_TENANT_AGENT_GID)) === true)
            && hostConfig.ReadonlyRootfs === true
            && hostConfig.Tmpfs?.['/tmp'] === this.getTenantTmpfsOptions()
            && hostConfig.Tmpfs?.[TENANT_BACKEND_LOGS_MOUNT] === TENANT_BACKEND_LOGS_TMPFS_OPTIONS
            && hostConfig.Privileged !== true
            && (!hostConfig.PidMode || hostConfig.PidMode === 'private')
            && (!hostConfig.IpcMode || hostConfig.IpcMode === 'private')
            && hostConfig.NetworkMode === networkMode
            && this.tenantRuntimeMatches(hostConfig, ownerLogin, extraHosts)
            && ports === null
            && Object.values((hostConfig.PortBindings ?? {}) as Record<string, unknown[] | null | undefined>).every(bindings => !bindings || bindings.length === 0)
            && hostConfig.PublishAllPorts !== true;
    }

    /**
     * The creation fingerprint records the requested HostConfig, not Docker's effective configuration. Before
     * the opt-in stale-image handoff, check the isolation fields from inspect as well: Docker may report empty
     * arrays (or null) for unset device fields, but any actual extra capability, security option, or device is
     * a reason to recreate. This deliberately does not affect the ordinary image/configuration path.
     */
    protected tenantBackendIsolationMatches(inspect: Dockerode.ContainerInspectInfo): boolean {
        const host = (inspect as Dockerode.ContainerInspectInfo & { HostConfig?: {
            CapAdd?: string[] | null;
            CapDrop?: string[] | null;
            SecurityOpt?: string[] | null;
            Devices?: unknown[] | null;
            DeviceCgroupRules?: string[] | null;
            DeviceRequests?: unknown[] | null;
            Privileged?: boolean;
        } }).HostConfig ?? {};
        const sameValues = (actual: readonly string[] | null | undefined, expected: readonly string[]): boolean =>
            Array.isArray(actual) && actual.length === expected.length
                && expected.every(value => actual.includes(value));
        const noEntries = (actual: readonly unknown[] | null | undefined): boolean => !actual || actual.length === 0;
        return sameValues(host.CapAdd, ['SETUID', 'SETGID'])
            && sameValues(host.CapDrop, ['ALL'])
            && sameValues(host.SecurityOpt, ['no-new-privileges:true'])
            && noEntries(host.Devices)
            && noEntries(host.DeviceCgroupRules)
            && noEntries(host.DeviceRequests)
            && host.Privileged !== true;
    }

    async stopTenantContainer(ownerLogin?: string): Promise<void> {
        const name = this.containerNameForTenant(ownerLogin);
        const nodes = await this.verifiedDockerNodesForTenant(ownerLogin);
        try {
            for (const node of nodes) {
                try {
                    await node.docker.getContainer(name).stop({ t: 10 });
                    break;
                } catch (error) {
                    if (this.isDockerAlreadyStopped(error)) {
                        break;
                    }
                    if (!this.isDockerNotFound(error)) {
                        throw error;
                    }
                }
            }
        } finally {
            this.tenantRoots.delete(name);
            this.tenantMounts.delete(name);
        }
    }

    wrapShellForTenantContainer(
        ownerLogin: string | undefined,
        cwd: string,
        file: string,
        args: readonly string[],
        tenantRootHostPath?: string,
        environment?: NodeJS.ProcessEnv,
    ): { file: string; args: string[] } {
        const containerName = this.containerNameForTenant(ownerLogin);
        const root = tenantRootHostPath ?? this.tenantRoots.get(containerName);
        const containerCwd = this.toContainerPath(cwd, root);
        const containerArgs = !root
            ? [...args]
            : file === 'git' ? this.translateTenantGitArgs(args, root) : this.translateTenantShellArgs(args, root);
        return {
            file: 'docker',
            args: [
                ...this.dockerCliGlobalArgs(ownerLogin),
                'exec',
                '-i',
                // Callers (QaapTenantSpawnService.spawn / spawnArgvPrepared) launch this docker CLI
                // with exactly `environment` as its process env, so values are inherited by name and
                // never appear on the docker argv (`docker events` exec_create, `ps`).
                ...this.buildTenantEnvironmentArgs(environment, true),
                '--user',
                this.getTenantContainerUser(),
                '-w',
                containerCwd,
                containerName,
                file,
                ...containerArgs,
            ],
        };
    }

    wrapInteractiveTerminalForTenant(
        ownerLogin: string | undefined,
        cwd: string,
        file: string,
        args: readonly string[],
        tenantRootHostPath?: string,
        environment?: NodeJS.ProcessEnv,
    ): { file: string; args: string[] } {
        const containerName = this.containerNameForTenant(ownerLogin);
        const root = tenantRootHostPath ?? this.tenantRoots.get(containerName);
        const containerCwd = this.toContainerPath(cwd, root);
        return {
            file: this.dockerCliExecutable(),
            args: [
                ...this.dockerCliGlobalArgs(ownerLogin),
                'exec',
                '-it',
                // The node-pty launch env is merged/mutated after this wrapper runs (process.env merge,
                // extension env collections, HOME overlay), so it cannot be proven equal to
                // `environment`: keep passing explicit values here.
                ...this.buildTenantEnvironmentArgs(environment),
                '--user',
                this.getTenantContainerUser(),
                '-w',
                containerCwd,
                containerName,
                file,
                // Managed shells (project bootstrap / preview) embed the host cwd, e.g.
                // `bash -l -c "cd -- '<reposRoot>/users/<login>/<repo>' && npm install"`.
                ...(root ? this.translateTenantShellArgs(args, root) : args),
            ],
        };
    }

    /**
     * Build `docker exec -e` flags without exposing the shared Docker/backend control plane.
     *
     * With `inheritByName`, only the variable NAME is emitted (`-e KEY`): the docker CLI copies the
     * value from its own process env, so secrets (git credential headers, provider keys, task
     * tokens) never appear in the docker argv. Only use it when the docker CLI child is launched
     * with exactly `environment` as its env — otherwise the variable is silently not set.
     */
    protected buildTenantEnvironmentArgs(environment?: NodeJS.ProcessEnv, inheritByName = false): string[] {
        if (!environment) {
            return [];
        }
        const args: string[] = [];
        for (const [key, value] of Object.entries(environment)) {
            if (value === undefined || TENANT_WORKER_ENV_DENYLIST.has(key) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
                continue;
            }
            args.push('-e', inheritByName ? key : `${key}=${value}`);
        }
        return args;
    }

    toContainerPath(hostPath: string, tenantRootHostPath?: string): string {
        // Collapse `.`/`..` segments before the prefix checks: `<root>/../other` string-starts-with
        // `<root>/` but must not be translated to `/workspace/../other`.
        const normalized = path.posix.normalize(hostPath.replace(/\\/g, '/')).replace(/\/$/, '');
        const root = tenantRootHostPath?.replace(/\\/g, '/').replace(/\/$/, '');
        if (!root) {
            throw new Error('Cannot translate a tenant cwd without the validated tenant mount root.');
        }
        const mounts = [...this.tenantMounts.values()].find(candidate =>
            [candidate.reposRoot, candidate.worktreesRoot, candidate.parallelRoot]
                .map(value => value.replace(/\\/g, '/').replace(/\/$/, ''))
                .includes(root));
        if (mounts) {
            const candidates: Array<{ root: string; mount: string }> = [
                { root: mounts.reposRoot, mount: WORKSPACE_MOUNT },
                { root: mounts.worktreesRoot, mount: WORKTREES_MOUNT },
                { root: mounts.parallelRoot, mount: PARALLEL_MOUNT },
            ];
            for (const candidate of candidates) {
                const candidateRoot = candidate.root.replace(/\\/g, '/').replace(/\/$/, '');
                if (normalized === candidateRoot) {
                    return candidate.mount;
                }
                const candidatePrefix = `${candidateRoot}/`;
                if (normalized.startsWith(candidatePrefix)) {
                    return `${candidate.mount}/${normalized.slice(candidatePrefix.length)}`;
                }
            }
            throw new Error(`Tenant path ${normalized} is outside the validated tenant mounts.`);
        }
        if (normalized === root) {
            return WORKSPACE_MOUNT;
        }
        const prefix = `${root}/`;
        if (!normalized.startsWith(prefix)) {
            throw new Error(`Tenant cwd ${normalized} is outside its mounted tenant root ${root}.`);
        }
        return `${WORKSPACE_MOUNT}/${normalized.slice(prefix.length)}`;
    }

    protected tenantMountsForDocker(mounts: QaapTenantMountSet): QaapTenantMountSet {
        return {
            reposRoot: this.dockerMountSource(mounts.reposRoot, 'repos'),
            worktreesRoot: this.dockerMountSource(mounts.worktreesRoot, 'worktrees'),
            parallelRoot: this.dockerMountSource(mounts.parallelRoot, 'parallel'),
        };
    }

    /**
     * Translate control-plane paths to the path visible on a remote Docker node. The default is an
     * identical path, which is appropriate when every node mounts the same NFS/ Ceph volume at the
     * canonical location. Explicit mappings are useful when the backend and Docker nodes use
     * different mount prefixes.
     */
    protected dockerMountSource(hostPath: string, kind: 'repos' | 'worktrees' | 'parallel' | 'tenant-config' | 'tenant-egress'): string {
        const localRoot = kind === 'repos'
            ? resolveQaapReposRoot()
            : kind === 'worktrees'
                ? resolveQaapWorktreesRoot()
                : kind === 'parallel'
                    ? resolveQaapParallelRoot()
                    : kind === 'tenant-egress'
                        ? this.tenantEgressAllowlist.egressRoot()
                        : resolveQaapTenantConfigRoot();
        const remoteRoot = kind === 'repos'
            ? process.env.QAAP_DOCKER_REMOTE_REPOS_ROOT?.trim()
            : kind === 'worktrees'
                ? process.env.QAAP_DOCKER_REMOTE_WORKTREES_ROOT?.trim()
                : kind === 'parallel'
                    ? process.env.QAAP_DOCKER_REMOTE_PARALLEL_ROOT?.trim()
                    : kind === 'tenant-egress'
                        ? this.remoteTenantEgressRoot()
                        : process.env.QAAP_DOCKER_REMOTE_TENANT_CONFIG_ROOT?.trim();
        const normalizedHost = this.normalizeHostPath(hostPath);
        if (!remoteRoot) {
            return normalizedHost;
        }
        const relative = path.relative(this.normalizeHostPath(localRoot), normalizedHost);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            throw new Error(`Docker mount ${hostPath} is outside the configured ${kind} root.`);
        }
        const normalizedRemoteRoot = remoteRoot.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
        if (!normalizedRemoteRoot.startsWith('/')) {
            const setting = kind === 'tenant-config' ? 'TENANT_CONFIG' : kind === 'tenant-egress' ? 'TENANT_EGRESS' : kind.toUpperCase();
            throw new Error(`QAAP_DOCKER_REMOTE_${setting}_ROOT must be an absolute path on the Docker node.`);
        }
        return normalizedRemoteRoot === '/'
            ? `/${relative.replace(/\\/g, '/')}`
            : `${normalizedRemoteRoot}/${relative.replace(/\\/g, '/')}`;
    }

    /**
     * Where the Docker node sees the control plane's `<data root>/egress`. Set it explicitly with
     * `QAAP_DOCKER_REMOTE_TENANT_EGRESS_ROOT`; otherwise, when the tenant data root is `<data root>/users` (the
     * default layout), it is the sibling `egress` of `QAAP_DOCKER_REMOTE_TENANT_CONFIG_ROOT`, because both
     * directories sit in the same control-plane volume.
     */
    protected remoteTenantEgressRoot(): string | undefined {
        const explicit = process.env.QAAP_DOCKER_REMOTE_TENANT_EGRESS_ROOT?.trim();
        if (explicit) {
            return explicit;
        }
        const remoteConfig = process.env.QAAP_DOCKER_REMOTE_TENANT_CONFIG_ROOT?.trim();
        if (!remoteConfig) {
            return undefined;
        }
        const localConfig = this.normalizeHostPath(resolveQaapTenantConfigRoot());
        const localEgress = this.normalizeHostPath(this.tenantEgressAllowlist.egressRoot());
        if (path.dirname(localConfig) !== path.dirname(localEgress)) {
            throw new Error('Set QAAP_DOCKER_REMOTE_TENANT_EGRESS_ROOT: the tenant egress directory is not next to the tenant data root.');
        }
        const trimmed = remoteConfig.replace(/\\/g, '/').replace(/\/+$/, '');
        const parent = trimmed.slice(0, trimmed.lastIndexOf('/')) || '/';
        return parent === '/' ? '/egress' : `${parent}/egress`;
    }

    protected normalizeDockerMountPath(hostPath: string): string {
        return hostPath.replace(/\\/g, '/').replace(/\/$/, '');
    }

    protected tenantContainerHasExpectedNetworks(
        inspect: Dockerode.ContainerInspectInfo,
        networkMode: string,
        directEgressNetwork?: string,
    ): boolean {
        const networks = (inspect as Dockerode.ContainerInspectInfo & {
            NetworkSettings?: { Networks?: Record<string, unknown> };
        }).NetworkSettings?.Networks ?? {};
        const attached = Object.keys(networks);
        return networkMode === 'none'
            ? attached.every(name => name === 'none')
            : attached.length === (directEgressNetwork ? 2 : 1)
                && attached.includes(networkMode)
                && (!directEgressNetwork || attached.includes(directEgressNetwork));
    }

    protected tenantContainerMatches(
        inspect: Dockerode.ContainerInspectInfo,
        mounts: QaapTenantMountSet,
        networkMode: string,
        directEgressNetwork?: string,
        extraHosts?: readonly string[],
    ): boolean {
        const raw = inspect as Dockerode.ContainerInspectInfo & {
            Config?: { User?: string; Image?: string; Labels?: Record<string, string>; Env?: string[] };
            HostConfig?: {
                Memory?: number;
                NanoCpus?: number;
                PidsLimit?: number | null;
                SecurityOpt?: string[];
                CapDrop?: string[];
                ReadonlyRootfs?: boolean;
                Tmpfs?: Record<string, string>;
                NetworkMode?: string;
                Privileged?: boolean;
                PidMode?: string;
                IpcMode?: string;
                Runtime?: string;
                CgroupParent?: string;
                ExtraHosts?: string[] | null;
            };
            NetworkSettings?: { Networks?: Record<string, unknown> };
            Mounts?: Array<{ Source?: string; Destination?: string; RW?: boolean }>;
        };
        const expectedMounts = [
            { source: this.dockerMountSource(mounts.reposRoot, 'repos'), destination: WORKSPACE_MOUNT },
            { source: this.dockerMountSource(mounts.worktreesRoot, 'worktrees'), destination: WORKTREES_MOUNT },
            { source: this.dockerMountSource(mounts.parallelRoot, 'parallel'), destination: PARALLEL_MOUNT },
        ];
        const hostConfig = raw.HostConfig ?? {};
        const labels = raw.Config?.Labels ?? {};
        const env = new Set(raw.Config?.Env ?? []);
        const expectedEnv = Object.entries(this.tenantEgressProxyEnv()).map(([key, value]) => `${key}=${value}`);
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-container'] === 'true'
            && raw.Config?.User === this.getTenantContainerUser()
            && raw.Config?.Image === this.getTenantImage()
            && expectedEnv.every(entry => env.has(entry))
            && this.tenantContainerHasExpectedNetworks(inspect, networkMode, directEgressNetwork)
            && raw.Mounts?.length === expectedMounts.length
            && expectedMounts.every(expected => raw.Mounts?.some(actual =>
                actual.Destination === expected.destination
                && this.normalizeDockerMountPath(actual.Source ?? '') === this.normalizeDockerMountPath(expected.source)
                && actual.RW === true) === true)
            && hostConfig.Memory === this.getTenantMemoryLimitFor(labels['com.qaap.tenant-login'])
            && hostConfig.NanoCpus === this.getTenantCpuLimitFor(labels['com.qaap.tenant-login'])
            && hostConfig.PidsLimit === this.getTenantPidsLimitFor(labels['com.qaap.tenant-login'])
            && hostConfig.SecurityOpt?.includes('no-new-privileges:true') === true
            && hostConfig.CapDrop?.includes('ALL') === true
            && hostConfig.ReadonlyRootfs === true
            && hostConfig.Tmpfs?.['/tmp'] === this.getTenantTmpfsOptions()
            && hostConfig.Privileged !== true
            // Docker Desktop reports the default IPC namespace as `private`; reject only
            // host/container namespace sharing, not the safe private default.
            && (!hostConfig.PidMode || hostConfig.PidMode === 'private')
            && (!hostConfig.IpcMode || hostConfig.IpcMode === 'private')
            && hostConfig.NetworkMode === networkMode
            && this.tenantRuntimeMatches(hostConfig, labels['com.qaap.tenant-login'], extraHosts);
    }

    /** Derive the complete per-tenant mount set from any one of its canonical roots. */
    protected tenantMountsForRoot(hostPath: string): QaapTenantMountSet {
        const normalized = this.normalizeHostPath(hostPath);
        const segment = path.basename(normalized);
        if (!segment || segment === '.' || segment === path.sep) {
            throw new Error(`Cannot derive a tenant segment from root ${hostPath}.`);
        }
        return {
            reposRoot: this.normalizeHostPath(path.join(resolveQaapReposRoot(), QAAP_USER_REPOS_SEGMENT, segment)),
            worktreesRoot: this.normalizeHostPath(path.join(resolveQaapWorktreesRoot(), segment)),
            parallelRoot: this.normalizeHostPath(path.join(resolveQaapParallelRoot(), segment)),
        };
    }

    /** Translate absolute host paths embedded in Git arguments to the tenant worker namespace. */
    protected translateTenantGitArgs(args: readonly string[], tenantRootHostPath: string): string[] {
        return args.map(arg => {
            if (!path.isAbsolute(arg) && !/^[A-Za-z]:[\\/]/.test(arg)) {
                return arg;
            }
            try {
                return this.toContainerPath(arg, tenantRootHostPath);
            } catch {
                // URLs and paths outside the tenant mounts are not rewritten; the cwd/mount guard
                // remains authoritative and Git will reject an inaccessible path inside the worker.
                return arg;
            }
        });
    }

    /**
     * Rewrite host tenant roots embedded anywhere inside shell/argv strings (for example
     * `cd -- '<reposRoot>/users/<login>/<repo>' && npm install`) to their worker mount paths. The
     * worker only sees its own mounts, so a host path is never meaningful inside it. Matches require
     * a path boundary on both sides so `/other/<root>` or `<root>-suffix` are left untouched.
     */
    protected translateTenantShellArgs(args: readonly string[], tenantRootHostPath: string): string[] {
        const pairs = this.tenantHostMountPairs(tenantRootHostPath)
            .sort((left, right) => right.root.length - left.root.length);
        if (pairs.length === 0) {
            return [...args];
        }
        const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`(^|[^A-Za-z0-9_.\\-/])(${pairs.map(pair => escape(pair.root)).join('|')})(?=$|[/'"\\s;&|)<>\`])`, 'g');
        return args.map(arg => arg.replace(pattern, (_match, prefix: string, hostRoot: string) =>
            `${prefix}${pairs.find(pair => pair.root === hostRoot)!.mount}`));
    }

    /** Host root → worker mount pairs of the tenant owning `tenantRootHostPath`; the inverse of {@link toContainerPath}. */
    tenantWorkerMountPairs(tenantRootHostPath: string): Array<{ root: string; mount: string }> {
        return this.tenantHostMountPairs(tenantRootHostPath);
    }

    /** Host root → worker mount pairs for the tenant owning `tenantRootHostPath` (POSIX separators). */
    protected tenantHostMountPairs(tenantRootHostPath: string): Array<{ root: string; mount: string }> {
        const clean = (value: string): string => value.replace(/\\/g, '/').replace(/\/$/, '');
        const root = clean(tenantRootHostPath);
        if (!root || root === '/') {
            return [];
        }
        const mounts = [...this.tenantMounts.values()].find(candidate =>
            [candidate.reposRoot, candidate.worktreesRoot, candidate.parallelRoot].map(clean).includes(root));
        if (!mounts) {
            return [{ root, mount: WORKSPACE_MOUNT }];
        }
        return [
            { root: clean(mounts.reposRoot), mount: WORKSPACE_MOUNT },
            { root: clean(mounts.worktreesRoot), mount: WORKTREES_MOUNT },
            { root: clean(mounts.parallelRoot), mount: PARALLEL_MOUNT },
        ].filter(pair => pair.root && pair.root !== '/');
    }

    protected isDockerNotFound(error: unknown): boolean {
        return (error as { statusCode?: number } | undefined)?.statusCode === 404;
    }

    protected isDockerConflict(error: unknown): boolean {
        const statusCode = (error as { statusCode?: number } | undefined)?.statusCode;
        const message = error instanceof Error ? error.message : String(error);
        return statusCode === 409 || /\bconflict\b/i.test(message);
    }

    protected warnIfTenantNetworkAddressPoolIsExhausted(networkName: string, error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        if (/non-overlapping/i.test(message)) {
            console.warn(`[qaap-docker] Could not create tenant network ${networkName}: Docker could not allocate a non-overlapping address pool. `
                + 'Configure the Docker daemon default-address-pools (for example base 10.200.0.0/16, size 24). '
                + `Docker reported: ${message}`);
        }
    }

    protected isDockerAlreadyStopped(error: unknown): boolean {
        return (error as { statusCode?: number } | undefined)?.statusCode === 304;
    }

    protected getTenantMemoryLimit(): number {
        const raw = process.env.QAAP_TENANT_MEMORY_LIMIT?.trim();
        const num = raw ? Number.parseInt(raw, 10) : Number.NaN;
        // 3 GiB: tenant backend under load (~600 MiB) + 3 agent CLIs (~400 MiB each) + one
        // verification build (~500 MiB) + used tmpfs; 2 GiB left no room for the verification pass.
        return Number.isInteger(num) && num > 0 ? num : 3 * 1024 * 1024 * 1024;
    }

    /** `QAAP_TENANT_MEMORY_LIMIT` only when the operator set it explicitly; it pins every tenant and ignores the plan. */
    protected explicitTenantMemoryLimit(): number | undefined {
        const raw = process.env.QAAP_TENANT_MEMORY_LIMIT?.trim();
        const num = raw ? Number.parseInt(raw, 10) : Number.NaN;
        return Number.isInteger(num) && num > 0 ? num : undefined;
    }

    /** Memory before the overrides: the explicit operator pin, else the owner's plan sizing, else the operator default. */
    protected getTenantMemoryBaseFor(ownerLogin: string | undefined): number {
        if (this.explicitTenantMemoryLimit() !== undefined) {
            return this.getTenantMemoryLimit();
        }
        return this.tenantResourceSizing?.peek(ownerLogin)?.memoryBytes ?? this.getTenantMemoryLimit();
    }

    /**
     * Container memory (`Memory` and `MemorySwap`) for `ownerLogin`: the plan memory (or the default),
     * raised by `QAAP_TENANT_MEMORY_LIMIT_OVERRIDES`, plus the Qaap platform reserve, so Qaap's own
     * processes do not eat into the plan memory. An explicit `QAAP_TENANT_MEMORY_LIMIT` pin is the
     * total container size and gets no reserve.
     */
    protected getTenantMemoryLimitFor(ownerLogin: string | undefined): number {
        const userBytes = QaapTenantResourceOverrides.memoryBytes(ownerLogin, this.getTenantMemoryBaseFor(ownerLogin));
        if (this.explicitTenantMemoryLimit() !== undefined) {
            return userBytes;
        }
        return QaapTenantResourceOverrides.withPlatformMemoryReserve(userBytes);
    }

    /**
     * Mount options of the tenant `/tmp` tmpfs (which also holds the tenant HOME). The size comes
     * from `QAAP_TENANT_TMPFS_SIZE` (`<n>[k|m|g]`, default 512m). Values that are malformed or not
     * below half of the container memory limit fall back to the default: tmpfs pages are charged to
     * the container memory cgroup, so a larger tmpfs would let a full `/tmp` OOM-kill the tenant.
     */
    protected getTenantTmpfsOptions(): string {
        return `${TENANT_TMPFS_BASE_OPTIONS},size=${this.getTenantTmpfsSize()}`;
    }

    protected getTenantTmpfsSize(): string {
        const raw = process.env.QAAP_TENANT_TMPFS_SIZE?.trim().toLowerCase();
        if (!raw) {
            return TENANT_TMPFS_DEFAULT_SIZE;
        }
        const match = /^(\d+)([kmg]?)$/.exec(raw);
        const multiplier = match ? { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[match[2] as '' | 'k' | 'm' | 'g'] : 0;
        const bytes = match ? Number.parseInt(match[1], 10) * multiplier : 0;
        if (!match || bytes <= 0 || bytes > this.getTenantMemoryLimit() / 2) {
            if (!this.warnedInvalidTmpfsSize) {
                this.warnedInvalidTmpfsSize = true;
                console.warn(`[qaap-docker] Ignoring QAAP_TENANT_TMPFS_SIZE=${raw}: expected <n>[k|m|g] no larger than half of `
                    + `QAAP_TENANT_MEMORY_LIMIT; using ${TENANT_TMPFS_DEFAULT_SIZE}.`);
            }
            return TENANT_TMPFS_DEFAULT_SIZE;
        }
        return `${match[1]}${match[2]}`;
    }

    protected warnedInvalidTmpfsSize = false;

    protected getTenantCpuLimit(): number {
        const raw = process.env.QAAP_TENANT_CPU_LIMIT?.trim();
        const num = raw ? Number.parseFloat(raw) : Number.NaN;
        return Number.isFinite(num) && num > 0 ? Math.floor(num * 1e9) : 2 * 1e9;
    }

    /** `QAAP_TENANT_CPU_LIMIT` only when the operator set it explicitly; it pins every tenant and ignores the plan. */
    protected explicitTenantCpuLimit(): number | undefined {
        const raw = process.env.QAAP_TENANT_CPU_LIMIT?.trim();
        const num = raw ? Number.parseFloat(raw) : Number.NaN;
        return Number.isFinite(num) && num > 0 ? Math.floor(num * 1e9) : undefined;
    }

    protected getTenantCpuBaseFor(ownerLogin: string | undefined): number {
        if (this.explicitTenantCpuLimit() !== undefined) {
            return this.getTenantCpuLimit();
        }
        return this.tenantResourceSizing?.peek(ownerLogin)?.nanoCpus ?? this.getTenantCpuLimit();
    }

    protected getTenantCpuLimitFor(ownerLogin: string | undefined): number {
        return QaapTenantResourceOverrides.nanoCpus(ownerLogin, this.getTenantCpuBaseFor(ownerLogin));
    }

    /**
     * Brings a tenant container's Memory and NanoCpus to the owner's current sizing with `docker update`,
     * so a plan or project memory change never recreates a running container. Returns the inspect to
     * validate: re-read after an update, unchanged otherwise. A refused update (for example a memory
     * limit below current usage) keeps the container as it is and is retried by the next ensure.
     */
    protected async syncTenantResourceLimits(
        docker: Dockerode,
        name: string,
        inspect: Dockerode.ContainerInspectInfo,
        ownerLogin: string | undefined,
    ): Promise<Dockerode.ContainerInspectInfo> {
        const memory = this.getTenantMemoryLimitFor(ownerLogin);
        const nanoCpus = this.getTenantCpuLimitFor(ownerLogin);
        // PidsLimit too: a raised default reaches running tenants live instead of failing the hostConfig match
        // (which would recreate the backend on its next wake).
        const pidsLimit = this.getTenantPidsLimitFor(ownerLogin);
        const host = inspect.HostConfig as { Memory?: number; NanoCpus?: number; PidsLimit?: number | null } | undefined;
        if (host?.Memory === memory && host?.NanoCpus === nanoCpus && host?.PidsLimit === pidsLimit) {
            return inspect;
        }
        try {
            const container = docker.getContainer(name);
            await container.update({ Memory: memory, MemorySwap: memory, NanoCpus: nanoCpus, PidsLimit: pidsLimit });
            console.info(`[qaap-docker] Updated resource limits of ${name}: ${memory} bytes memory, ${nanoCpus / 1e9} CPU, ${pidsLimit} pids.`);
            return await container.inspect();
        } catch (error) {
            console.warn(`[qaap-docker] Could not update resource limits of ${name}: ${error instanceof Error ? error.message : String(error)}`);
            return inspect;
        }
    }

    /**
     * Applies the owner's current plan sizing to their existing tenant containers right away, after a
     * per-project memory choice changed. Returns how many containers were updated; a no-op outside Docker.
     */
    async applyTenantResourceLimits(ownerLogin: string): Promise<number> {
        const login = ownerLogin.trim().toLowerCase();
        if (!login || !this.isEnabled()) {
            return 0;
        }
        await this.tenantResourceSizing?.refresh(login);
        const docker = await this.getDocker(login);
        let updated = 0;
        for (const name of [this.containerNameForTenant(login), this.backendContainerNameForTenant(login)]) {
            let inspect: Dockerode.ContainerInspectInfo;
            try {
                inspect = await docker.getContainer(name).inspect();
            } catch (error) {
                if (this.isDockerNotFound(error)) {
                    continue;
                }
                throw error;
            }
            const labels = inspect.Config?.Labels ?? {};
            if (labels['com.qaap.managed'] !== 'true' || labels['com.qaap.tenant-login'] !== login) {
                continue;
            }
            const after = await this.syncTenantResourceLimits(docker, name, inspect, login);
            if (after !== inspect) {
                updated += 1;
            }
        }
        return updated;
    }

    protected getTenantPidsLimit(): number {
        const raw = process.env.QAAP_TENANT_PIDS_LIMIT?.trim();
        const num = raw ? Number.parseInt(raw, 10) : Number.NaN;
        // Docker's pids cgroup counts THREADS: one IDE session (plugin host + eslint/json/python language servers)
        // is ~35-50, a busy agent turn adds its own tools. 256 was exhausted by a few page reloads (QA, Dec 2026);
        // 1024 matches the task sandbox and still contains a fork bomb (memory is the real bound).
        return Number.isInteger(num) && num > 0 ? num : QAAP_TENANT_DEFAULT_PIDS_LIMIT;
    }

    protected getTenantPidsLimitFor(ownerLogin: string | undefined): number {
        const limit = QaapTenantResourceOverrides.pidsLimit(ownerLogin, this.getTenantPidsLimit());
        return this.getTenantRuntime(ownerLogin) === 'runsc' ? limit * QAAP_RUNSC_PIDS_FACTOR : limit;
    }

    protected getTenantBackendIngressRelayMemoryLimit(): number {
        return Math.min(this.getTenantMemoryLimit(), TENANT_BACKEND_INGRESS_RELAY_MEMORY_CAP);
    }

    protected getTenantBackendIngressRelayCpuLimit(): number {
        return Math.min(this.getTenantCpuLimit(), TENANT_BACKEND_INGRESS_RELAY_CPU_CAP);
    }

    protected getTenantBackendIngressRelayPidsLimit(): number {
        return Math.min(this.getTenantPidsLimit(), TENANT_BACKEND_INGRESS_RELAY_PIDS_CAP);
    }

    /**
     * The `Config.Image` comparison in the match checks only sees the tag. A locally built serving image
     * (`qaap-theia:local`) keeps its tag across deploys, so also require the container to run the image the
     * tag currently points at; otherwise a deploy never reaches existing tenant containers.
     */
    protected async runsCurrentTenantImage(docker: Dockerode, inspect: Dockerode.ContainerInspectInfo): Promise<boolean> {
        try {
            const current = await docker.getImage(this.getTenantImage()).inspect();
            return !current.Id || inspect.Image === current.Id;
        } catch {
            // Unknown or missing image: keep the existing container rather than fail the request.
            return true;
        }
    }

    protected getTenantImage(): string {
        const image = process.env.QAAP_TENANT_DOCKER_IMAGE?.trim() || process.env.QAAP_THEIA_IMAGE?.trim();
        if (image) {
            return image;
        }
        const cloudMode = process.env.QAAP_CLOUD_MODE?.trim().toLowerCase();
        if (process.env.NODE_ENV === 'production' || cloudMode === 'docker') {
            throw new Error('QAAP_TENANT_DOCKER_IMAGE or QAAP_THEIA_IMAGE is required for hosted tenant workers.');
        }
        return DEFAULT_IMAGE;
    }

    protected getTenantRuntime(ownerLogin?: string): QaapTenantRuntime {
        return resolveQaapTenantRuntime(ownerLogin, process.env);
    }

    /**
     * `/etc/hosts` entries a gVisor tenant needs. Docker's embedded DNS does not work under runsc, so the
     * only internal name a tenant uses, its Squid proxy, is written with the address it has right now. The
     * address changes when Squid is recreated: the matchers then see a stale entry and recreate the container.
     */
    protected async tenantRunscExtraHosts(docker: Dockerode, networkMode: string, ownerLogin?: string): Promise<readonly string[]> {
        if (this.getTenantRuntime(ownerLogin) !== 'runsc' || networkMode === 'none') {
            return [];
        }
        if (!process.env.QAAP_TENANT_EGRESS_PROXY_IMAGE?.trim()) {
            throw new Error('gVisor tenants require QAAP_TENANT_EGRESS_PROXY_IMAGE.');
        }
        const proxyName = this.tenantEgressProxyNameFor(ownerLogin);
        const inspect = await docker.getContainer(proxyName).inspect() as Dockerode.ContainerInspectInfo & {
            NetworkSettings?: { Networks?: Record<string, { IPAddress?: string } | undefined> };
        };
        const address = inspect.NetworkSettings?.Networks?.[networkMode]?.IPAddress;
        if (!inspect.State?.Running || !address) {
            throw new Error(`Tenant egress proxy ${proxyName} has no address on ${networkMode}.`);
        }
        return [`${QAAP_TENANT_EGRESS_PROXY_ALIAS}:${address}`];
    }

    /** `HostConfig` fragment of a container that runs tenant code; empty under runc. */
    protected tenantRuntimeHostConfig(ownerLogin: string | undefined, extraHosts: readonly string[]): { Runtime?: string; CgroupParent?: string; ExtraHosts?: string[] } {
        return this.getTenantRuntime(ownerLogin) === 'runsc'
            ? {
                Runtime: QAAP_RUNSC_RUNTIME_NAME,
                CgroupParent: qaapTenantCgroupParent(ownerLogin),
                ...(extraHosts.length > 0 ? { ExtraHosts: [...extraHosts] } : {}),
            }
            : {};
    }

    /** An existing container must run the tenant's runtime with current `/etc/hosts` entries, in both directions. */
    protected tenantRuntimeMatches(
        hostConfig: { Runtime?: string; CgroupParent?: string; ExtraHosts?: string[] | null },
        ownerLogin: string | undefined,
        extraHosts: readonly string[] = [],
    ): boolean {
        const runsc = this.getTenantRuntime(ownerLogin) === 'runsc';
        const hosts = hostConfig.ExtraHosts ?? [];
        return (hostConfig.Runtime === QAAP_RUNSC_RUNTIME_NAME) === runsc
            && (hostConfig.CgroupParent || '') === (runsc ? qaapTenantCgroupParent(ownerLogin) : '')
            && hosts.length === (runsc ? extraHosts.length : 0)
            && (!runsc || extraHosts.every(entry => hosts.includes(entry)));
    }

    protected getTenantContainerUser(): string {
        if (isQaapHostedRuntime(process.env)) {
            // Fail closed: hosted daemons are verified rootless, and the tenant backend must run as
            // that rootless uid 0 so every agent is dropped to the separate QAAP_AGENT_UID. Any other
            // configured uid/gid throws (hosted startup refuses it too: assertQaapHostedTenantIsolation).
            return resolveQaapHostedTenantContainerUser(process.env);
        }
        const rootlessDocker = /^(1|true)$/i.test(process.env.QAAP_DOCKER_ROOTLESS?.trim() ?? '');
        const configuredUid = Number.parseInt(process.env.QAAP_TENANT_CONTAINER_UID?.trim() ?? '', 10);
        // Root inside a rootless daemon maps to the unprivileged host account that owns the
        // persistent bind mounts. It is therefore the only container uid that can share the
        // rootful control-plane's 0700 tenant state without weakening those permissions. Never
        // allow the same setting against a rootful daemon; it would be a real root escape.
        const uid = rootlessDocker && configuredUid === 0
            ? 0
            : this.parsePositiveInteger(process.env.QAAP_TENANT_CONTAINER_UID, 1000);
        const configuredGid = Number.parseInt(process.env.QAAP_TENANT_CONTAINER_GID?.trim() ?? '', 10);
        const gid = rootlessDocker && configuredUid === 0 && configuredGid === 0
            ? 0
            : this.parsePositiveInteger(process.env.QAAP_TENANT_CONTAINER_GID, uid);
        return `${uid}:${gid}`;
    }

    /**
     * In-container agent storage root for tenant backends: a directory on the tenant's private,
     * disk-backed config mount, or `off` when the operator disabled the relocation on the control plane.
     */
    protected getTenantBackendAgentStorageRoot(): string {
        return QaapTenantAgentStorageEnv.isDisabled(process.env[QAAP_TENANT_AGENT_STORAGE_ROOT_ENV])
            ? 'off'
            : path.posix.join(TENANT_BACKEND_QAAP_HOME_MOUNT, QAAP_TENANT_AGENT_STORAGE_DIRNAME);
    }

    protected getTenantContainerHome(): string {
        return process.env.QAAP_TENANT_CONTAINER_HOME?.trim() || '/tmp/qaap-home';
    }

    protected getTenantNetworkMode(ownerLogin?: string): string {
        // `bridge` is deliberately not accepted: it is a shared Docker network and allows one
        // tenant worker to probe another worker. The isolated bridge stays internal; direct egress
        // uses a separate per-tenant bridge only when no allowlisting proxy is configured. `none`
        // disables all network access for deployments that do not need model/package downloads.
        const mode = process.env.QAAP_TENANT_NETWORK_MODE?.trim().toLowerCase() || 'isolated-bridge';
        if (mode === 'none') {
            return mode;
        }
        if (mode !== 'isolated-bridge') {
            throw new Error(`Unsafe or unsupported tenant network mode is not allowed: ${mode}. Use isolated-bridge or none.`);
        }
        return this.tenantNetworkNameFor(ownerLogin);
    }

    protected async ensureTenantNetwork(docker: Dockerode, networkName: string, ownerLogin?: string): Promise<void> {
        let existingNetwork: Dockerode.Network | undefined;
        let existingInspect: {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        } | undefined;
        try {
            existingNetwork = docker.getNetwork(networkName);
            existingInspect = await existingNetwork.inspect();
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }
        if (existingNetwork && existingInspect) {
            if (!this.tenantNetworkMatches(existingInspect, networkName)) {
                throw new Error(`Tenant network ${networkName} has an unexpected isolation configuration; refusing to reuse it.`);
            }
            await this.ensureTenantEgressProxyAttached(docker, networkName, ownerLogin);
            return;
        }
        let network: Dockerode.Network;
        try {
            network = await docker.createNetwork({
                Name: networkName,
                Driver: 'bridge',
                Internal: true,
                CheckDuplicate: true,
                Labels: {
                    'com.qaap.managed': 'true',
                    ...qaapDockerNamespaceLabels(),
                    'com.qaap.tenant-network': 'true',
                    'com.qaap.tenant-network-name': networkName,
                },
                // This bridge is internal and unique to one tenant. Its worker, backend, relay and
                // optional allowlist proxy need intra-tenant connectivity; Internal:true still blocks
                // their direct Internet egress, and no other tenant is attached to this bridge.
                Options: { 'com.docker.network.bridge.enable_icc': 'true' },
            });
        } catch (error) {
            this.warnIfTenantNetworkAddressPoolIsExhausted(networkName, error);
            if (!this.isDockerConflict(error)) {
                throw error;
            }
            // Another tenant operation won the create race. Inspect its network below and
            // accept it only if it has this tenant's complete isolation configuration.
            network = docker.getNetwork(networkName);
        }
        const inspect = await network.inspect() as {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        };
        if (!this.tenantNetworkMatches(inspect, networkName)) {
            throw new Error(`Tenant network ${networkName} was not created with the required isolation configuration.`);
        }
        await this.ensureTenantEgressProxyAttached(docker, networkName, ownerLogin);
    }

    protected async ensureTenantDirectEgressNetwork(
        docker: Dockerode,
        networkName: string,
        ownerLogin?: string,
    ): Promise<void> {
        const tenantLogin = ownerLogin?.trim().toLowerCase() || '__anonymous__';
        let network: Dockerode.Network;
        try {
            network = docker.getNetwork(networkName);
            const inspect = await network.inspect() as {
                Name?: string;
                Driver?: string;
                Internal?: boolean;
                Labels?: Record<string, string>;
                Options?: Record<string, string>;
            };
            if (!this.tenantDirectEgressNetworkMatches(inspect, networkName, tenantLogin)) {
                throw new Error(`Tenant direct egress network ${networkName} has an unexpected configuration.`);
            }
            return;
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }
        try {
            network = await docker.createNetwork({
                Name: networkName,
                Driver: 'bridge',
                Internal: false,
                CheckDuplicate: true,
                Labels: {
                    'com.qaap.managed': 'true',
                    ...qaapDockerNamespaceLabels(),
                    'com.qaap.tenant-egress-network': 'true',
                    'com.qaap.tenant-login': tenantLogin,
                },
                Options: { 'com.docker.network.bridge.enable_icc': 'false' },
            });
        } catch (error) {
            this.warnIfTenantNetworkAddressPoolIsExhausted(networkName, error);
            if (!this.isDockerConflict(error)) {
                throw error;
            }
            // A concurrent backend or worker may already have created it. The common inspect
            // and match below validates Docker's network rather than trusting the conflict.
            network = docker.getNetwork(networkName);
        }
        const inspect = await network.inspect() as {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        };
        if (!this.tenantDirectEgressNetworkMatches(inspect, networkName, tenantLogin)) {
            throw new Error(`Tenant direct egress network ${networkName} was not created with the required configuration.`);
        }
    }

    protected tenantDirectEgressNetworkMatches(
        network: {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        },
        networkName: string,
        ownerLogin: string,
    ): boolean {
        return network.Name === networkName
            && network.Driver === 'bridge'
            && network.Internal === false
            && network.Labels?.['com.qaap.managed'] === 'true'
            && network.Labels?.['com.qaap.tenant-egress-network'] === 'true'
            && network.Labels?.['com.qaap.tenant-login'] === ownerLogin.toLowerCase()
            && network.Options?.['com.docker.network.bridge.enable_icc'] === 'false';
    }

    protected async ensureTenantIngressNetwork(docker: Dockerode, networkName: string, ownerLogin: string): Promise<void> {
        let network: Dockerode.Network;
        try {
            network = docker.getNetwork(networkName);
            const inspect = await network.inspect() as {
                Name?: string;
                Driver?: string;
                Internal?: boolean;
                Labels?: Record<string, string>;
                Options?: Record<string, string>;
            };
            if (!this.tenantIngressNetworkMatches(inspect, networkName, ownerLogin)) {
                throw new Error(`Tenant ingress network ${networkName} has an unexpected configuration.`);
            }
            return;
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }
        try {
            network = await docker.createNetwork({
                Name: networkName,
                Driver: 'bridge',
                Internal: false,
                CheckDuplicate: true,
                Labels: {
                    'com.qaap.managed': 'true',
                    ...qaapDockerNamespaceLabels(),
                    'com.qaap.tenant-ingress-network': 'true',
                    'com.qaap.tenant-login': ownerLogin.toLowerCase(),
                },
                Options: { 'com.docker.network.bridge.enable_icc': 'false' },
            });
        } catch (error) {
            this.warnIfTenantNetworkAddressPoolIsExhausted(networkName, error);
            throw error;
        }
        const inspect = await network.inspect() as {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        };
        if (!this.tenantIngressNetworkMatches(inspect, networkName, ownerLogin)) {
            throw new Error(`Tenant ingress network ${networkName} was not created with the required configuration.`);
        }
    }

    protected tenantIngressNetworkMatches(
        network: {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        },
        networkName: string,
        ownerLogin: string,
    ): boolean {
        return network.Name === networkName
            && network.Driver === 'bridge'
            && network.Internal === false
            && network.Labels?.['com.qaap.managed'] === 'true'
            && network.Labels?.['com.qaap.tenant-ingress-network'] === 'true'
            && network.Labels?.['com.qaap.tenant-login'] === ownerLogin.toLowerCase()
            && network.Options?.['com.docker.network.bridge.enable_icc'] === 'false';
    }

    protected tenantEgressProxyEnv(): Record<string, string> {
        if (!process.env.QAAP_TENANT_EGRESS_PROXY_IMAGE?.trim()) {
            return {};
        }
        const proxy = `http://${QAAP_TENANT_EGRESS_PROXY_ALIAS}:3128`;
        return {
            // Node 22.23 native fetch ignores HTTP(S)_PROXY unless this is set; the tenant backend calls GitHub with fetch.
            NODE_USE_ENV_PROXY: '1',
            // With NODE_USE_ENV_PROXY every Node process prints "[UNDICI-EHPA] Warning: EnvHttpProxyAgent is
            // experimental" on stderr: in each terminal and in every agent CLI log. Silence that one code only.
            NODE_OPTIONS: '--disable-warning=UNDICI-EHPA',
            HTTP_PROXY: proxy,
            HTTPS_PROXY: proxy,
            http_proxy: proxy,
            https_proxy: proxy,
            NO_PROXY: 'localhost,127.0.0.1,::1',
            no_proxy: 'localhost,127.0.0.1,::1',
        };
    }

    protected tenantEgressProxyNameFor(ownerLogin?: string): string {
        const tenant = ownerLogin?.trim().toLowerCase() || '__anonymous__';
        const hash = crypto.createHash('sha256').update(`tenant-egress-proxy\u0000${tenant}`).digest('hex').slice(0, 12);
        return qaapDockerName(`qaap-egress-${hash}`);
    }

    protected async ensureTenantEgressProxyAttached(docker: Dockerode, networkName: string, ownerLogin?: string): Promise<void> {
        const image = process.env.QAAP_TENANT_EGRESS_PROXY_IMAGE?.trim();
        if (!image) {
            return;
        }
        const tenant = ownerLogin?.trim() || '__anonymous__';
        const proxyName = this.tenantEgressProxyNameFor(tenant);
        await this.ensureTenantEgressUplink(docker);
        let container: Dockerode.Container | undefined;
        let inspect: Dockerode.ContainerInspectInfo | undefined;
        try {
            container = docker.getContainer(proxyName);
            inspect = await container.inspect();
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }

        if (inspect && container) {
            const owned = this.isManagedTenantEgressProxyFor(inspect, tenant);
            const matches = owned
                && this.tenantEgressProxyMatches(inspect, tenant, networkName, image)
                && await this.tenantEgressProxyImageIsCurrent(docker, inspect, image);
            if (!matches) {
                if (!owned) {
                    throw new Error(`Tenant egress proxy ${proxyName} has an unexpected image, network, or security configuration.`);
                }
                console.warn(`[qaap-docker] Recreating stale tenant egress proxy ${proxyName}.`);
                await container.remove({ force: true });
                container = undefined;
                inspect = undefined;
            }
        }

        if (inspect && container) {
            if (!inspect.State?.Running) {
                await container.start();
            }
            const networks = (inspect as Dockerode.ContainerInspectInfo & {
                NetworkSettings?: { Networks?: Record<string, unknown> };
            }).NetworkSettings?.Networks ?? {};
            if (!networks[networkName]) {
                await docker.getNetwork(networkName).connect({
                    Container: proxyName,
                    EndpointConfig: { Aliases: [QAAP_TENANT_EGRESS_PROXY_ALIAS] },
                });
            }
            return;
        }

        // The tenant's extra hosts live in a control-plane directory that must exist (with a sentinel-only
        // domains.txt at least) before Squid starts, so the ACL file it parses is never missing.
        const egressDirectory = await this.tenantEgressAllowlist.materialize(tenant);
        container = await docker.createContainer({
            name: proxyName,
            Image: image,
            User: 'proxy',
            Cmd: ['squid', '-N', '-f', '/etc/squid/squid.conf'],
            Labels: {
                'com.qaap.managed': 'true',
                ...qaapDockerNamespaceLabels(),
                'com.qaap.tenant-egress-proxy': 'true',
                'com.qaap.tenant-login': tenant.toLowerCase(),
            },
            HostConfig: {
                LogConfig: resolveQaapDockerLogConfig(),
                // Attach the outbound network first so Squid keeps its default route there when
                // the isolated tenant interface is added next.
                NetworkMode: qaapDockerName(QAAP_TENANT_EGRESS_UPLINK),
                CapDrop: ['ALL'],
                SecurityOpt: ['no-new-privileges:true'],
                ReadonlyRootfs: true,
                Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
                // A DIRECTORY mount (never the file): the control plane replaces domains.txt by rename,
                // which a single-file bind would not see. Read-only, and outside every tenant-writable tree.
                Binds: [`${this.dockerMountSource(egressDirectory, 'tenant-egress')}:${QAAP_TENANT_EGRESS_SQUID_DIR}:ro`],
                Memory: TENANT_EGRESS_PROXY_MEMORY,
                PidsLimit: TENANT_EGRESS_PROXY_PIDS,
                NanoCpus: TENANT_EGRESS_PROXY_NANO_CPUS,
                AutoRemove: false,
            },
        });
        await docker.getNetwork(networkName).connect({
            Container: proxyName,
            EndpointConfig: { Aliases: [QAAP_TENANT_EGRESS_PROXY_ALIAS] },
        });
        await container.start();
    }

    /**
     * Makes the tenant's Squid re-read its extra hosts after the control plane rewrote `domains.txt`.
     * Squid runs as PID 1 (`-N`), where SIGHUP means "reconfigure": the ACL files are read again and
     * in-flight connections are untouched. A proxy that is not running (or not created yet) needs nothing: it
     * reads the file when it starts.
     */
    async reloadTenantEgressProxy(ownerLogin: string): Promise<boolean> {
        if (!process.env.QAAP_TENANT_EGRESS_PROXY_IMAGE?.trim()) {
            return false;
        }
        const docker = await this.getDocker(ownerLogin);
        try {
            const container = docker.getContainer(this.tenantEgressProxyNameFor(ownerLogin));
            const inspect = await container.inspect();
            if (!this.isManagedTenantEgressProxyFor(inspect, ownerLogin) || !inspect.State?.Running) {
                return false;
            }
            await container.kill({ signal: 'HUP' });
            return true;
        } catch (error) {
            if (this.isDockerNotFound(error)) {
                return false;
            }
            throw error;
        }
    }

    protected isManagedTenantEgressProxyFor(inspect: Dockerode.ContainerInspectInfo, ownerLogin: string): boolean {
        const labels = (inspect as Dockerode.ContainerInspectInfo & {
            Config?: { Labels?: Record<string, string> };
        }).Config?.Labels ?? {};
        return labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-egress-proxy'] === 'true'
            && labels['com.qaap.tenant-login'] === ownerLogin.toLowerCase();
    }

    protected async tenantEgressProxyImageIsCurrent(
        docker: Dockerode,
        inspect: Dockerode.ContainerInspectInfo,
        image: string,
    ): Promise<boolean> {
        const currentImage = await docker.getImage(image).inspect();
        return inspect.Image === currentImage.Id;
    }

    protected async ensureTenantEgressUplink(docker: Dockerode): Promise<Dockerode.Network> {
        let network: Dockerode.Network;
        try {
            network = docker.getNetwork(qaapDockerName(QAAP_TENANT_EGRESS_UPLINK));
            const inspect = await network.inspect() as {
                Name?: string;
                Driver?: string;
                Internal?: boolean;
                Labels?: Record<string, string>;
                Options?: Record<string, string>;
            };
            if (!this.tenantEgressUplinkMatches(inspect)) {
                throw new Error(`Tenant egress uplink ${qaapDockerName(QAAP_TENANT_EGRESS_UPLINK)} has an unexpected configuration.`);
            }
            return network;
        } catch (error) {
            if (!this.isDockerNotFound(error)) {
                throw error;
            }
        }
        try {
            network = await docker.createNetwork({
                Name: qaapDockerName(QAAP_TENANT_EGRESS_UPLINK),
                Driver: 'bridge',
                Internal: false,
                CheckDuplicate: true,
                Labels: { 'com.qaap.managed': 'true', 'com.qaap.tenant-egress-uplink': 'true', ...qaapDockerNamespaceLabels() },
                Options: { 'com.docker.network.bridge.enable_icc': 'false' },
            });
        } catch (error) {
            this.warnIfTenantNetworkAddressPoolIsExhausted(qaapDockerName(QAAP_TENANT_EGRESS_UPLINK), error);
            throw error;
        }
        const inspect = await network.inspect() as {
            Name?: string;
            Driver?: string;
            Internal?: boolean;
            Labels?: Record<string, string>;
            Options?: Record<string, string>;
        };
        if (!this.tenantEgressUplinkMatches(inspect)) {
            throw new Error(`Tenant egress uplink ${qaapDockerName(QAAP_TENANT_EGRESS_UPLINK)} was not created with the required configuration.`);
        }
        return network;
    }

    protected tenantEgressUplinkMatches(network: {
        Name?: string;
        Driver?: string;
        Internal?: boolean;
        Labels?: Record<string, string>;
        Options?: Record<string, string>;
    }): boolean {
        return network.Name === qaapDockerName(QAAP_TENANT_EGRESS_UPLINK)
            && network.Driver === 'bridge'
            && network.Internal === false
            && network.Labels?.['com.qaap.managed'] === 'true'
            && network.Labels?.['com.qaap.tenant-egress-uplink'] === 'true'
            && network.Options?.['com.docker.network.bridge.enable_icc'] === 'false';
    }

    protected tenantEgressProxyMatches(
        inspect: Dockerode.ContainerInspectInfo,
        ownerLogin: string,
        tenantNetwork: string,
        image: string,
    ): boolean {
        const raw = inspect as Dockerode.ContainerInspectInfo & {
            Config?: { User?: string; Image?: string; Cmd?: string[]; Labels?: Record<string, string> };
            HostConfig?: {
                NetworkMode?: string;
                CapDrop?: string[];
                SecurityOpt?: string[];
                ReadonlyRootfs?: boolean;
                Tmpfs?: Record<string, string>;
                Privileged?: boolean;
                PidMode?: string;
                IpcMode?: string;
            };
            Mounts?: Array<{ Type?: string; Source?: string; Destination?: string; RW?: boolean }>;
            NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] } | undefined> };
        };
        const labels = raw.Config?.Labels ?? {};
        const host = raw.HostConfig ?? {};
        // A proxy created before the per-tenant allowlist existed has no such mount; it is recreated once.
        // Exactly one bind/volume mount is expected; the /tmp tmpfs is not a host path, so it does not count
        // (some Docker versions list it in `Mounts`, which must not make every proxy look stale).
        const mounts = (raw.Mounts ?? []).filter(mount => mount.Type !== 'tmpfs');
        const expectedEgressSource = this.dockerMountSource(this.tenantEgressAllowlist.directoryFor(ownerLogin), 'tenant-egress');
        const egressMountIsCurrent = mounts.length === 1
            && mounts[0].Destination === QAAP_TENANT_EGRESS_SQUID_DIR
            && mounts[0].RW === false
            && this.normalizeDockerMountPath(mounts[0].Source ?? '') === this.normalizeDockerMountPath(expectedEgressSource);
        return egressMountIsCurrent
            && labels['com.qaap.managed'] === 'true'
            && labels['com.qaap.tenant-egress-proxy'] === 'true'
            && labels['com.qaap.tenant-login'] === ownerLogin.toLowerCase()
            && raw.Config?.Image === image
            && raw.Config?.User === 'proxy'
            && raw.Config?.Cmd?.join('\u0000') === ['squid', '-N', '-f', '/etc/squid/squid.conf'].join('\u0000')
            && host.NetworkMode === qaapDockerName(QAAP_TENANT_EGRESS_UPLINK)
            && (host as { Memory?: number }).Memory === TENANT_EGRESS_PROXY_MEMORY
            && (host as { PidsLimit?: number }).PidsLimit === TENANT_EGRESS_PROXY_PIDS
            && (host as { NanoCpus?: number }).NanoCpus === TENANT_EGRESS_PROXY_NANO_CPUS
            && host.CapDrop?.includes('ALL') === true
            && host.SecurityOpt?.includes('no-new-privileges:true') === true
            && host.ReadonlyRootfs === true
            && host.Tmpfs?.['/tmp'] === 'rw,noexec,nosuid,nodev,size=16m'
            && host.Privileged !== true
            && (!host.PidMode || host.PidMode === 'private')
            && (!host.IpcMode || host.IpcMode === 'private')
            && Object.keys(raw.NetworkSettings?.Networks ?? {}).length === 2
            && raw.NetworkSettings?.Networks?.[qaapDockerName(QAAP_TENANT_EGRESS_UPLINK)] !== undefined
            && raw.NetworkSettings?.Networks?.[tenantNetwork]?.Aliases?.includes(QAAP_TENANT_EGRESS_PROXY_ALIAS) === true;
    }

    protected tenantNetworkMatches(network: {
        Name?: string;
        Driver?: string;
        Internal?: boolean;
        Labels?: Record<string, string>;
        Options?: Record<string, string>;
    }, networkName: string): boolean {
        return network.Name === networkName
            && network.Driver === 'bridge'
            && network.Internal === true
            && network.Labels?.['com.qaap.managed'] === 'true'
            && network.Labels?.['com.qaap.tenant-network'] === 'true'
            && network.Options?.['com.docker.network.bridge.enable_icc'] === 'true';
    }

    protected parsePositiveInteger(raw: string | undefined, fallback: number): number {
        const value = Number.parseInt(raw?.trim() || '', 10);
        return Number.isInteger(value) && value > 0 ? value : fallback;
    }

    protected normalizeHostPath(hostPath: string): string {
        return path.resolve(hostPath.replace(/\\/g, path.sep));
    }

    protected hostPathFromUri(workspaceUri: string): string {
        if (workspaceUri.startsWith('file://')) {
            return FileUri.fsPath(workspaceUri);
        }
        return path.resolve(workspaceUri);
    }
}
