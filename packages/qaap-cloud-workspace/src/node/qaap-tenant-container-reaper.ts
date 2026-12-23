// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapDockerOrchestrator, type QaapManagedTenantContainer } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapTenantRuntimeMetrics } from './qaap-tenant-runtime-metrics';
import { QaapTenantRuntimeStore, type QaapTenantRuntimeRecord } from './qaap-tenant-runtime-store';
import { QaapBillingStore } from './qaap-billing-store';
import { QaapTenantBackendImageRefresher } from './qaap-tenant-backend-refresher';

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_PAUSE_AFTER_MS = 30 * 60 * 1000;
/** Below one minute a phone that briefly backgrounds the tab would pay a cold start on return. */
export const MIN_TENANT_IDLE_TIMEOUT_MS = 60 * 1000;
/** Above a week an idle runtime effectively never releases its memory. */
export const MAX_TENANT_IDLE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_DESTROY_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_FIRST_SWEEP_DELAY_MS = 30 * 1000;

export function resolveTenantRuntimeDuration(raw: string | undefined, fallback: number): number {
    const value = Number.parseInt(raw?.trim() || '', 10);
    return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Freezes idle tenant backends (`docker pause`, resumed in well under a second on the next request),
 * stops idle tenant runtimes and destroys their ephemeral containers after a retention TTL.
 */
@injectable()
export class QaapTenantContainerReaper implements BackendApplicationContribution {

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    @inject(QaapTenantActivityTracker)
    protected readonly activity: QaapTenantActivityTracker;

    @inject(QaapTenantRuntimeStore)
    protected readonly store: QaapTenantRuntimeStore;

    @inject(QaapTenantRuntimeMetrics)
    protected readonly metrics: QaapTenantRuntimeMetrics;

    /** Owner plans (`idlePauseMinutes`); absent in harnesses, where the env fallback applies. */
    @inject(QaapBillingStore) @optional()
    protected readonly billing: QaapBillingStore | undefined;

    /** Refreshes stale tenant backends in the background; absent in harnesses, where nothing is refreshed. */
    @inject(QaapTenantBackendImageRefresher) @optional()
    protected readonly refresher: QaapTenantBackendImageRefresher | undefined;

    protected timer: NodeJS.Timeout | undefined;
    protected firstSweepTimer: NodeJS.Timeout | undefined;
    protected ticking = false;
    /** Consecutive sweeps where a running tenant backend could not answer the busy probe. */
    protected readonly unansweredBusyProbes = new Map<string, number>();
    /** Last rejected/clamped `QAAP_TENANT_IDLE_TIMEOUT_MS` value already warned about. */
    protected warnedIdleTimeoutValue: string | undefined;

    onStart(): void {
        if (!this.isEnabled()) {
            return;
        }
        this.firstSweepTimer = setTimeout(() => {
            this.firstSweepTimer = undefined;
            void this.sweep();
        }, this.firstSweepDelayMs());
        this.firstSweepTimer.unref?.();
        this.timer = setInterval(() => { void this.sweep(); }, this.intervalMs());
        this.timer.unref?.();
    }

    onStop(): void {
        if (this.firstSweepTimer) {
            clearTimeout(this.firstSweepTimer);
            this.firstSweepTimer = undefined;
        }
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    isEnabled(): boolean {
        const configured = process.env.QAAP_TENANT_REAPER_ENABLED?.trim();
        if (configured !== undefined && configured !== '') {
            return /^(1|true|yes)$/i.test(configured);
        }
        // Docker-hosted runtimes get lifecycle management by default; the explicit flag can still
        // disable it during rollout or incident response. Local/non-Docker runtimes are inert.
        return this.docker.isEnabled();
    }

    /**
     * `QAAP_TENANT_IDLE_TIMEOUT_MS`: how long a tenant runtime may stay without activity before the
     * reaper stops it (default 30 minutes). Non-integer values fall back to the default and values
     * outside [{@link MIN_TENANT_IDLE_TIMEOUT_MS}, {@link MAX_TENANT_IDLE_TIMEOUT_MS}] are clamped;
     * both are logged once per distinct value.
     */
    protected idleTimeoutMs(): number {
        const raw = process.env.QAAP_TENANT_IDLE_TIMEOUT_MS?.trim() ?? '';
        if (!raw) {
            return DEFAULT_IDLE_TIMEOUT_MS;
        }
        const parsed = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
        const resolved = Number.isSafeInteger(parsed)
            ? Math.min(MAX_TENANT_IDLE_TIMEOUT_MS, Math.max(MIN_TENANT_IDLE_TIMEOUT_MS, parsed))
            : DEFAULT_IDLE_TIMEOUT_MS;
        if (resolved !== parsed && this.warnedIdleTimeoutValue !== raw) {
            this.warnedIdleTimeoutValue = raw;
            console.warn(`[qaap-runtime] QAAP_TENANT_IDLE_TIMEOUT_MS=${JSON.stringify(raw)} is outside `
                + `${MIN_TENANT_IDLE_TIMEOUT_MS}..${MAX_TENANT_IDLE_TIMEOUT_MS} or not an integer; using ${resolved}ms.`);
        }
        return resolved;
    }

    /**
     * `QAAP_TENANT_PAUSE_AFTER_MS`: how long a tenant backend may stay without activity before the
     * reaper freezes it (default 30 minutes). A frozen backend keeps its memory but no CPU, so the
     * next request resumes it instead of paying a cold backend boot. `0`, or a value not below the
     * idle timeout, disables freezing and leaves only the stop.
     */
    protected pauseAfterMs(): number {
        return resolveTenantRuntimeDuration(process.env.QAAP_TENANT_PAUSE_AFTER_MS, DEFAULT_PAUSE_AFTER_MS);
    }

    /**
     * Freeze threshold of one tenant: its owner's plan `idlePauseMinutes` when the plan can be read,
     * otherwise {@link pauseAfterMs}. The stop and destroy thresholds do not depend on the plan.
     */
    protected async pauseAfterMsFor(tenantLogin: string): Promise<number> {
        if (this.billing) {
            try {
                const entitlements = await this.billing.getEntitlements(tenantLogin);
                return entitlements.idlePauseMinutes * 60 * 1000;
            } catch (error) {
                console.warn(`[qaap-runtime] Could not read the plan of ${tenantLogin}; using the default idle pause: `
                    + (error instanceof Error ? error.message : String(error)));
            }
        }
        return this.pauseAfterMs();
    }

    protected destroyAfterMs(): number {
        return resolveTenantRuntimeDuration(process.env.QAAP_TENANT_DESTROY_AFTER_MS, DEFAULT_DESTROY_AFTER_MS);
    }

    protected intervalMs(): number {
        return Math.max(1_000, resolveTenantRuntimeDuration(process.env.QAAP_TENANT_REAPER_INTERVAL_MS, DEFAULT_INTERVAL_MS));
    }

    protected firstSweepDelayMs(): number {
        return Math.max(0, resolveTenantRuntimeDuration(process.env.QAAP_TENANT_REAPER_FIRST_SWEEP_DELAY_MS, DEFAULT_FIRST_SWEEP_DELAY_MS));
    }

    async sweep(now = Date.now()): Promise<void> {
        if (!this.isEnabled() || !this.docker.isEnabled() || this.ticking) {
            return;
        }
        this.ticking = true;
        try {
            const discovered = await this.docker.listManagedTenantContainers();
            const records = new Map(this.store.list().map(record => [record.tenantLogin, record]));
            const byContainerId = new Map<string, QaapTenantRuntimeRecord>();
            for (const record of records.values()) {
                if (record.workerContainerId) {
                    byContainerId.set(record.workerContainerId, record);
                }
                if (record.backendContainerId) {
                    byContainerId.set(record.backendContainerId, record);
                }
            }
            // Older worker containers predate the tenant-login label. They are only attributed
            // when their id is already present in durable metadata; unknown containers remain
            // visible to operators but are never touched by the reaper.
            const containers = discovered.flatMap(container => container.tenantLogin
                ? [container]
                : (() => {
                    const record = byContainerId.get(container.containerId);
                    return record ? [{ ...container, tenantLogin: record.tenantLogin }] : [];
                })());
            const byTenant = this.groupByTenant(containers);
            for (const [tenantLogin, tenantContainers] of byTenant) {
                const current = records.get(tenantLogin) ?? this.adopt(tenantLogin, tenantContainers, now);
                if (!records.has(tenantLogin)) {
                    records.set(tenantLogin, current);
                }
            }
            const candidates = [...records.values()].filter(record => byTenant.has(record.tenantLogin));
            this.metrics.recordScan(candidates.length);
            // Before the idle checks, and over every record: a destroyed runtime can have work waiting too.
            for (const record of records.values()) {
                await this.wakeIfDue(record.tenantLogin, byTenant.get(record.tenantLogin) ?? [], now);
            }
            for (const candidate of candidates) {
                await this.reconcile(candidate, byTenant.get(candidate.tenantLogin) ?? [], now);
            }
            await this.docker.retryDeferredTenantBackendRecreations();
            await this.docker.reconcileTenantRuntimes();
            // Not awaited: a refresh can take minutes and must not delay the next sweep. It is a no-op unless its flag is on.
            this.refresher?.kick(now);
        } catch (error) {
            console.warn(`[qaap-runtime] reaper scan failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.ticking = false;
        }
    }

    /** Wakes a sleeping backend that said it would have work now (a task continued when a usage limit resets). */
    protected async wakeIfDue(tenantLogin: string, containers: readonly QaapManagedTenantContainer[], now: number): Promise<void> {
        const record = this.store.get(tenantLogin);
        if (record?.wakeAt === undefined || record.wakeAt > now) {
            return;
        }
        // Once: a backend that is awake, or fails to wake, is not tried again at every sweep.
        this.store.setState(tenantLogin, record.state, { wakeAt: undefined }, now);
        if (containers.some(container => container.kind === 'backend' && container.running && !container.paused)) {
            return;
        }
        if (this.billing && !await this.billing.hasCloudAccess(tenantLogin, now)) {
            return;
        }
        try {
            await this.docker.ensureTenantBackend(tenantLogin, this.docker.tenantRootForLogin(tenantLogin));
            this.store.setState(tenantLogin, 'active', { idleSince: undefined, stoppedAt: undefined, destroyAfter: undefined, lastError: undefined }, now);
            this.activity.touch(tenantLogin, 'agent', now);
            console.info(`[qaap-runtime] woke tenant ${tenantLogin} for scheduled work`);
        } catch (error) {
            console.warn(`[qaap-runtime] could not wake tenant ${tenantLogin}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    protected groupByTenant(containers: readonly QaapManagedTenantContainer[]): Map<string, QaapManagedTenantContainer[]> {
        const grouped = new Map<string, QaapManagedTenantContainer[]>();
        for (const container of containers) {
            if (!container.tenantLogin) {
                continue;
            }
            const current = grouped.get(container.tenantLogin) ?? [];
            current.push(container);
            grouped.set(container.tenantLogin, current);
        }
        return grouped;
    }

    protected adopt(
        tenantLogin: string,
        containers: readonly QaapManagedTenantContainer[],
        now: number,
    ): QaapTenantRuntimeRecord {
        const running = containers.some(container => container.running);
        return this.store.setState(tenantLogin, running ? 'active' : 'stopped', {
            lastActivityAt: new Date(now).toISOString(),
            stoppedAt: running ? undefined : new Date(now).toISOString(),
            workerContainerId: containers.find(container => container.kind === 'worker')?.containerId,
            backendContainerId: containers.find(container => container.kind === 'backend')?.containerId,
            reaperEnabled: true,
        }, now);
    }

    protected async reconcile(
        candidate: QaapTenantRuntimeRecord,
        containers: readonly QaapManagedTenantContainer[],
        now: number,
    ): Promise<void> {
        if (this.activity.isProtected(candidate.tenantLogin, now)) {
            return;
        }
        // A background refresh is recreating this backend: stopping or freezing it now would race the recreation.
        if (this.refresher?.isRefreshing(candidate.tenantLogin)) {
            return;
        }
        const latest = this.store.get(candidate.tenantLogin) ?? candidate;
        const lastActivity = Date.parse(latest.lastActivityAt ?? '');
        const activityAt = Number.isFinite(lastActivity) ? lastActivity : now;
        // A frozen backend still holds its memory, so it is stopped on the same idle timeout.
        const hasRunning = containers.some(container => container.running || container.paused);

        if (hasRunning && (latest.state === 'active' || latest.state === 'error') && now - activityAt >= this.idleTimeoutMs()) {
            const idleSince = latest.idleSince ?? new Date(now).toISOString();
            this.store.setState(candidate.tenantLogin, 'idle', {
                idleSince,
                workerContainerId: containers.find(container => container.kind === 'worker')?.containerId,
                backendContainerId: containers.find(container => container.kind === 'backend')?.containerId,
                reaperEnabled: true,
                lastError: undefined,
            }, now);
            await this.stopIfStillIdle(candidate.tenantLogin, activityAt, now, containers);
            return;
        }

        if (hasRunning && latest.state === 'idle' && now - activityAt >= this.idleTimeoutMs()) {
            await this.stopIfStillIdle(candidate.tenantLogin, activityAt, now, containers);
            return;
        }

        const pauseAfter = await this.pauseAfterMsFor(candidate.tenantLogin);
        if ((latest.state === 'active' || latest.state === 'error')
            && pauseAfter > 0 && pauseAfter < this.idleTimeoutMs() && now - activityAt >= pauseAfter
            && containers.some(container => container.kind === 'backend' && container.running)) {
            await this.pauseIfStillIdle(candidate.tenantLogin, activityAt, now, containers);
            return;
        }

        if (!hasRunning && (latest.state === 'stopped' || latest.state === 'error') && latest.destroyAfter) {
            const destroyAt = Date.parse(latest.destroyAfter);
            if (Number.isFinite(destroyAt) && destroyAt <= now) {
                await this.destroyIfStillStopped(candidate.tenantLogin, now);
            }
        }
    }

    /**
     * Agent turns on a per-tenant backend hold their lease inside that container, invisible to this
     * process. Ask the backend before stopping it, so closing the tab during a long turn never kills it.
     * A backend that cannot answer gets one more sweep of grace before it is treated as idle.
     */
    protected async tenantTurnState(
        tenantLogin: string,
        containers: readonly QaapManagedTenantContainer[],
    ): Promise<'busy' | 'unanswered' | 'idle'> {
        if (!containers.some(container => container.kind === 'backend' && container.running)) {
            this.unansweredBusyProbes.delete(tenantLogin);
            return 'idle';
        }
        const status = await this.docker.probeTenantBackendBusy(tenantLogin);
        if (status) {
            this.unansweredBusyProbes.delete(tenantLogin);
            const known = this.store.get(tenantLogin);
            if (known && known.wakeAt !== status.nextWorkAt) {
                this.store.setState(tenantLogin, known.state, { wakeAt: status.nextWorkAt });
            }
            // A PR autofix loop waiting for CI keeps the backend awake (bounded by the backend, 2 h after its last push).
            return status.busy || status.unattended ? 'busy' : 'idle';
        }
        const unanswered = (this.unansweredBusyProbes.get(tenantLogin) ?? 0) + 1;
        this.unansweredBusyProbes.set(tenantLogin, unanswered);
        if (unanswered < 2) {
            console.warn(`[qaap-runtime] tenant ${tenantLogin} did not answer the busy probe; postponing idle stop`);
            return 'unanswered';
        }
        this.unansweredBusyProbes.delete(tenantLogin);
        return 'idle';
    }

    protected async stopIfStillIdle(
        tenantLogin: string,
        activityAt: number,
        now: number,
        containers: readonly QaapManagedTenantContainer[] = [],
    ): Promise<void> {
        const latest = this.store.get(tenantLogin);
        if (!latest || this.activity.isProtected(tenantLogin, now) || Date.parse(latest.lastActivityAt ?? '') > activityAt) {
            return;
        }
        const turns = await this.tenantTurnState(tenantLogin, containers);
        if (turns === 'busy') {
            // A running turn is activity: keep the tenant active and restart its idle clock.
            this.store.setState(tenantLogin, 'active', { idleSince: undefined, reaperEnabled: true }, now);
            this.activity.touch(tenantLogin, 'agent', now);
            return;
        }
        if (turns === 'unanswered') {
            return;
        }
        try {
            await this.docker.stopTenantRuntime(tenantLogin);
            this.store.setState(tenantLogin, 'stopped', {
                stoppedAt: new Date(now).toISOString(),
                destroyAfter: new Date(now + this.destroyAfterMs()).toISOString(),
                reaperEnabled: true,
                lastError: undefined,
            }, now);
            this.metrics.recordStop(true);
            console.info(`[qaap-runtime] stopped idle tenant ${tenantLogin}`);
        } catch (error) {
            this.metrics.recordStop(false);
            this.store.setState(tenantLogin, 'idle', {
                reaperEnabled: true,
                lastError: error instanceof Error ? error.message : String(error),
            }, now);
            console.warn(`[qaap-runtime] could not stop tenant ${tenantLogin}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    protected async pauseIfStillIdle(
        tenantLogin: string,
        activityAt: number,
        now: number,
        containers: readonly QaapManagedTenantContainer[],
    ): Promise<void> {
        const latest = this.store.get(tenantLogin);
        if (!latest || this.activity.isProtected(tenantLogin, now) || Date.parse(latest.lastActivityAt ?? '') > activityAt) {
            return;
        }
        const turns = await this.tenantTurnState(tenantLogin, containers);
        if (turns === 'busy') {
            this.store.setState(tenantLogin, 'active', { idleSince: undefined, reaperEnabled: true }, now);
            this.activity.touch(tenantLogin, 'agent', now);
            return;
        }
        if (turns === 'unanswered') {
            return;
        }
        try {
            if (!await this.docker.pauseTenantBackend(tenantLogin)) {
                return;
            }
            // `idle` with a paused backend: the next request resumes it, the idle timeout stops it.
            this.store.setState(tenantLogin, 'idle', {
                idleSince: latest.idleSince ?? new Date(now).toISOString(),
                reaperEnabled: true,
                lastError: undefined,
            }, now);
            console.info(`[qaap-runtime] paused idle tenant backend ${tenantLogin}`);
        } catch (error) {
            console.warn(`[qaap-runtime] could not pause tenant ${tenantLogin}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    protected async destroyIfStillStopped(tenantLogin: string, now: number): Promise<void> {
        const latest = this.store.get(tenantLogin);
        if (!latest || (latest.state !== 'stopped' && latest.state !== 'error') || this.activity.isProtected(tenantLogin, now)) {
            return;
        }
        try {
            await this.docker.destroyTenantRuntime(tenantLogin);
            this.store.setState(tenantLogin, 'destroyed', {
                workerContainerId: undefined,
                backendContainerId: undefined,
                reaperEnabled: true,
                lastError: undefined,
            }, now);
            this.metrics.recordDestroy(true);
            console.info(`[qaap-runtime] destroyed retained containers for tenant ${tenantLogin}`);
        } catch (error) {
            this.metrics.recordDestroy(false);
            this.store.setState(tenantLogin, 'stopped', {
                reaperEnabled: true,
                lastError: error instanceof Error ? error.message : String(error),
            }, now);
            console.warn(`[qaap-runtime] could not destroy tenant ${tenantLogin}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
