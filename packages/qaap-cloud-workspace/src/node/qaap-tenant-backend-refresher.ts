// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    QaapDockerOrchestrator,
    type QaapManagedTenantContainer,
    type QaapTenantBackendRefreshResult,
} from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapTenantBackendContract, type QaapStaleImageLevel } from './qaap-tenant-backend-contract';
import { QaapTenantRuntimeStore, type QaapTenantRuntimeRecord } from './qaap-tenant-runtime-store';

/** A tenant backend must have been quiet at least this long before it is refreshed (30 min). */
const DEFAULT_QUIET_MS = 30 * 60 * 1000;
/** A tenant idle longer than this is not worth waking a backend for (24 h). */
const DEFAULT_ACTIVE_WITHIN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CONCURRENCY = 1;
const MAX_CONCURRENCY = 2;
/**
 * After a failed refresh a tenant waits this long before the next attempt on the same serving image; the wait doubles
 * with every further failure, up to the maximum. A tenant is never given up on (point 2 of the keep-serving review).
 */
const BACKOFF_BASE_MS = 5 * 60 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
/** Distinct tenants that fail in a row (no success in between) open the circuit: the failure is then not one tenant's. */
const CIRCUIT_TENANTS = 3;
/** How long an open circuit stays open before one trial refresh is tried. */
const CIRCUIT_COOLDOWN_MS = 30 * 60 * 1000;

interface RefreshCandidate {
    readonly tenantLogin: string;
    readonly record: QaapTenantRuntimeRecord;
    readonly paused: boolean;
    readonly lastActivityMs: number;
    /** Why a cheap check excluded it; logged only if its image turns out to be stale, so current tenants stay silent. */
    readonly skipReason?: 'protected' | 'expiring' | 'backoff';
}

interface RefreshRunCounters {
    refreshed: number;
    current: number;
    skipped: number;
    deferred: number;
    failed: number;
}

/**
 * Recreates stale tenant backends (an older image than the serving one) in the background, so the next user
 * visit finds them on the current image instead of paying the recreation. Off unless
 * `QAAP_TENANT_BACKEND_REFRESH` is set. Started by the reaper after each sweep, never awaited by it.
 *
 * It only touches backends that are running or frozen, quiet for a while, used within a day and not busy, and it
 * never interrupts a turn. A backend that was frozen is frozen again afterwards, unless somebody used the tenant
 * meanwhile or the refresh was deferred or failed.
 *
 * With `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY` a frozen backend is refreshed without the quiet time (nobody is using
 * it), and one that served an older image for too long is refreshed even under an open page. The store and the metrics are read, never written.
 */
@injectable()
export class QaapTenantBackendImageRefresher {

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    @inject(QaapTenantActivityTracker)
    protected readonly activity: QaapTenantActivityTracker;

    @inject(QaapTenantRuntimeStore)
    protected readonly store: QaapTenantRuntimeStore;

    /** The one run in flight; a kick while it runs does nothing. */
    protected running: Promise<void> | undefined;
    /** Tenants whose backend a refresh is currently recreating (the reaper must not stop or freeze them). */
    protected readonly inFlight = new Set<string>();
    /** Failed refreshes per tenant, with the time of the next attempt, for the per-image backoff. */
    protected readonly failures = new Map<string, { readonly image: string; count: number; retryAt: number }>();
    /** Tenants that failed in a row, with no success in between. */
    protected readonly failingTenants = new Set<string>();
    /** While set, the circuit is open until this time; cleared when a trial starts. */
    protected openUntil: number | undefined;
    /** The sweep time of the run in progress, for the backoff clock. */
    protected sweepNow = Date.now();

    /** True while the circuit is open: no refresh runs, not even one trial, until the cooldown is over. */
    protected get circuitOpen(): boolean {
        return this.openUntil !== undefined;
    }

    /** `QAAP_TENANT_BACKEND_REFRESH`: off by default; read on every kick so an operator can toggle it. */
    isEnabled(): boolean {
        return /^(1|true|yes)$/i.test(process.env.QAAP_TENANT_BACKEND_REFRESH?.trim() ?? '');
    }

    /**
     * Starts one refresh run unless one is already running. Returns at once: the run, its errors and its logs
     * stay inside this class. `now` is the sweep time the idle thresholds are measured from.
     */
    kick(now = Date.now()): void {
        if (this.running || !this.isEnabled()) {
            return;
        }
        this.running = this.runSweep(now)
            .catch(error => {
                console.warn(`[qaap-tenant] backend refresh run failed: ${errorMessage(error)}`);
            })
            .finally(() => {
                this.running = undefined;
            });
    }

    /** Resolves when the run in flight, if any, has finished. */
    async whenIdle(): Promise<void> {
        await this.running;
    }

    /** True while a refresh is recreating this tenant's backend. The reaper then neither stops nor freezes it. */
    isRefreshing(ownerLogin: string): boolean {
        return this.inFlight.has(ownerLogin.trim().toLowerCase());
    }

    /** `QAAP_TENANT_BACKEND_REFRESH_CONCURRENCY`: how many backends are refreshed at once, 1 or 2 (default 1). */
    protected concurrency(): number {
        const configured = parseNonNegativeInteger(process.env.QAAP_TENANT_BACKEND_REFRESH_CONCURRENCY, DEFAULT_CONCURRENCY);
        return Math.min(MAX_CONCURRENCY, Math.max(1, configured));
    }

    /** `QAAP_TENANT_BACKEND_REFRESH_QUIET_MS`: minimum time since the tenant's last activity (default 30 min). */
    protected quietMs(): number {
        return parseNonNegativeInteger(process.env.QAAP_TENANT_BACKEND_REFRESH_QUIET_MS, DEFAULT_QUIET_MS);
    }

    /** `QAAP_TENANT_BACKEND_REFRESH_ACTIVE_WITHIN_MS`: maximum time since the last activity (default 24 h). */
    protected activeWithinMs(): number {
        return parseNonNegativeInteger(process.env.QAAP_TENANT_BACKEND_REFRESH_ACTIVE_WITHIN_MS, DEFAULT_ACTIVE_WITHIN_MS);
    }

    protected async runSweep(now: number): Promise<void> {
        this.sweepNow = now;
        let trial = false;
        if (this.openUntil !== undefined) {
            if (now < this.openUntil) {
                return;
            }
            // The cooldown is over: one trial refresh. Its success closes the circuit, its failure opens it again.
            this.openUntil = undefined;
            trial = true;
            console.info('[qaap-tenant] backend refresh circuit half-open: one trial refresh');
        }
        if (!this.docker.isBackendPerTenantEnabled()) {
            return;
        }
        const started = Date.now();
        const concurrency = this.concurrency();
        const serving = await this.docker.describeTenantServingImage();
        const image = serving.id ?? serving.reference;
        const considered = await this.candidates(now, image);
        const stale: RefreshCandidate[] = [];
        let skippedBeforeRun = 0;
        for (const candidate of considered) {
            if (await this.docker.isTenantBackendImageStale(candidate.tenantLogin) !== true) {
                continue;
            }
            if (candidate.skipReason) {
                skippedBeforeRun += 1;
                this.logSkipped(candidate.tenantLogin, candidate.skipReason);
                continue;
            }
            stale.push(candidate);
        }
        if (stale.length === 0) {
            // The reaper kicks every few minutes; a run with nothing to refresh stays out of the logs.
            return;
        }
        console.info(`[qaap-tenant] backend refresh run start stale=${stale.length} candidates=${considered.length} `
            + `concurrency=${concurrency} image=${serving.reference} id=${serving.id ?? 'unknown'}`);
        const counters: RefreshRunCounters = { refreshed: 0, current: 0, skipped: skippedBeforeRun, deferred: 0, failed: 0 };
        const queue = trial ? stale.slice(0, 1) : [...stale];
        await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => this.drain(queue, image, counters)));
        if (this.circuitOpen) {
            console.warn(`[qaap-tenant] backend refresh run aborted: circuit open after ${CIRCUIT_TENANTS} tenants failed in a row; `
                + `no refresh before ${new Date(this.openUntil ?? now).toISOString()}`);
            return;
        }
        console.info(`[qaap-tenant] backend refresh run done refreshed=${counters.refreshed} current=${counters.current} `
            + `skipped=${counters.skipped} deferred=${counters.deferred} failed=${counters.failed} ms=${Date.now() - started}`);
    }

    /**
     * Running or frozen managed backends that pass the cheap checks, most recently used first. The image is
     * only needed for the per-image backoff.
     */
    protected async candidates(now: number, image: string): Promise<RefreshCandidate[]> {
        const backends = new Map<string, QaapManagedTenantContainer>();
        for (const container of await this.docker.listManagedTenantContainers()) {
            const login = container.tenantLogin?.trim().toLowerCase();
            if (login && container.kind === 'backend' && (container.running || container.paused)) {
                backends.set(login, container);
            }
        }
        const quietMs = this.quietMs();
        const activeWithinMs = this.activeWithinMs();
        const result: RefreshCandidate[] = [];
        for (const [login, container] of backends) {
            const record = this.store.get(login);
            if (!record) {
                continue;
            }
            const lastActivityMs = Date.parse(record.lastActivityAt ?? '');
            if (!Number.isFinite(lastActivityMs)) {
                continue;
            }
            const idleMs = now - lastActivityMs;
            const level = this.staleLevel(record, now);
            const overdue = level !== 'none';
            const quietEnough = idleMs >= quietMs || (container.paused === true && QaapTenantBackendContract.isKeepServingEnabled());
            if (!overdue && (!quietEnough || idleMs > activeWithinMs)) {
                continue;
            }
            const destroyAt = Date.parse(record.destroyAfter ?? '');
            const failure = this.failures.get(login);
            const skipReason = this.isHeld(login, level, now) ? 'protected'
                : Number.isFinite(destroyAt) && destroyAt - now < quietMs ? 'expiring'
                    : failure && failure.image === image && now < failure.retryAt ? 'backoff'
                        : undefined;
            result.push({ tenantLogin: login, record, paused: container.paused === true, lastActivityMs, skipReason });
        }
        return result.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
    }

    protected staleLevel(record: QaapTenantRuntimeRecord, now = Date.now()): QaapStaleImageLevel {
        return QaapTenantBackendContract.staleImageLevel(record.staleImageSince, now);
    }

    /**
     * Activity holds a backend, except a backend past the keep limit that only has open pages, and any backend past
     * the absolute cap (point 1): a turn or a download cannot hold it for ever.
     */
    protected isHeld(login: string, level: QaapStaleImageLevel, now = Date.now()): boolean {
        if (level === 'capped') {
            return false;
        }
        return this.activity.isProtected(login, now) && !(level === 'overdue' && this.activity.hasOnlyOpenConnections(login, now));
    }

    /** One worker of the pool: takes candidates from the shared queue until it is empty or the circuit opens. */
    protected async drain(queue: RefreshCandidate[], image: string, counters: RefreshRunCounters): Promise<void> {
        for (let next = queue.shift(); next && !this.circuitOpen; next = queue.shift()) {
            await this.refreshOne(next, image, counters);
        }
    }

    protected async refreshOne(candidate: RefreshCandidate, image: string, counters: RefreshRunCounters): Promise<void> {
        const login = candidate.tenantLogin;
        if (this.isHeld(login, this.staleLevel(candidate.record))) {
            counters.skipped += 1;
            this.logSkipped(login, 'protected');
            return;
        }
        const started = Date.now();
        this.inFlight.add(login);
        try {
            let result: QaapTenantBackendRefreshResult;
            try {
                result = await this.docker.refreshStaleTenantBackendInBackground(login);
            } catch (error) {
                result = { outcome: 'failed', wasPaused: candidate.paused, phases: {}, error: errorMessage(error) };
            }
            const ms = Date.now() - started;
            const phases = formatPhases(result.phases);
            switch (result.outcome) {
                case 'refreshed': {
                    const frozenAgain = result.wasPaused && await this.repause(candidate);
                    counters.refreshed += 1;
                    this.recordSuccess(login);
                    console.info(`[qaap-tenant] backend refresh ${login} refreshed ${ms}ms ${phases} restored=${frozenAgain ? 'paused' : 'running'}`);
                    break;
                }
                case 'current':
                    counters.current += 1;
                    break;
                case 'busy':
                case 'unanswered':
                case 'in-flight':
                    counters.skipped += 1;
                    this.logSkipped(login, result.outcome);
                    break;
                case 'deferred':
                    // Turns started meanwhile: the stale backend keeps serving and is never frozen.
                    counters.deferred += 1;
                    this.failingTenants.clear();
                    console.info(`[qaap-tenant] backend refresh ${login} deferred ${ms}ms ${phases}: agent turns are running; restored=running`);
                    break;
                case 'failed':
                    counters.failed += 1;
                    this.recordFailure(login, image, this.sweepNow);
                    console.warn(`[qaap-tenant] backend refresh ${login} failed ${ms}ms ${phases}: ${result.error ?? 'unknown error'}`);
                    break;
            }
        } finally {
            this.inFlight.delete(login);
        }
    }

    /**
     * Freezes a refreshed backend again, as the reaper had it, unless somebody used the tenant since the run
     * selected it or the protection window opened. Otherwise the backend stays running.
     */
    protected async repause(candidate: RefreshCandidate): Promise<boolean> {
        const login = candidate.tenantLogin;
        const latest = this.store.get(login);
        if (this.activity.isProtected(login) || (latest?.lastActivityAt ?? '') !== (candidate.record.lastActivityAt ?? '')) {
            return false;
        }
        try {
            return await this.docker.pauseTenantBackend(login);
        } catch (error) {
            console.warn(`[qaap-tenant] backend refresh ${login} could not be frozen again: ${errorMessage(error)}`);
            return false;
        }
    }

    protected recordSuccess(login: string): void {
        this.failures.delete(login);
        this.failingTenants.clear();
    }

    /**
     * Counts the failure of one tenant, which waits before its next attempt on this image (5 min, doubling, at most
     * 1 h). The circuit opens only when several different tenants fail in a row: one tenant's failures never stop the others.
     */
    protected recordFailure(login: string, image: string, now: number): void {
        const previous = this.failures.get(login);
        const count = previous?.image === image ? previous.count + 1 : 1;
        const wait = Math.min(BACKOFF_BASE_MS * 2 ** (count - 1), BACKOFF_MAX_MS);
        this.failures.set(login, { image, count, retryAt: now + wait });
        this.failingTenants.add(login);
        if (this.failingTenants.size >= CIRCUIT_TENANTS) {
            this.openUntil = now + CIRCUIT_COOLDOWN_MS;
            console.warn(`[qaap-tenant] backend refresh circuit open: ${this.failingTenants.size} tenants failed in a row`);
        }
    }

    protected logSkipped(login: string, reason: string): void {
        console.info(`[qaap-tenant] backend refresh ${login} skipped ${reason}`);
    }
}

function parseNonNegativeInteger(raw: string | undefined, fallback: number): number {
    const value = Number.parseInt(raw?.trim() || '', 10);
    return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function formatPhases(phases: Readonly<Record<string, number>>): string {
    const entries = Object.entries(phases).map(([phase, ms]) => `${phase}=${ms}ms`);
    return `phases=${entries.length > 0 ? entries.join(',') : '-'}`;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
