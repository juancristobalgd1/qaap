// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type {
    QaapManagedTenantContainer,
    QaapTenantBackendRefreshOutcome,
    QaapTenantBackendRefreshResult,
} from './qaap-docker-orchestrator';
import { QaapTenantBackendImageRefresher } from './qaap-tenant-backend-refresher';
import type { QaapTenantRuntimeRecord } from './qaap-tenant-runtime-store';

const NOW = 10_000_000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const ENV_KEYS = [
    'QAAP_TENANT_BACKEND_REFRESH',
    'QAAP_TENANT_BACKEND_REFRESH_CONCURRENCY',
    'QAAP_TENANT_BACKEND_REFRESH_QUIET_MS',
    'QAAP_TENANT_BACKEND_REFRESH_ACTIVE_WITHIN_MS',
    'QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY',
    'QAAP_TENANT_KEEP_SERVING_MAX_MS',
    'QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS',
] as const;

/** Docker, the orchestrator's refresh and the pause, replaced by recording fakes. */
class FakeOrchestrator {
    enabled = true;
    imageId: string | undefined = 'sha256:v1';
    readonly containers: QaapManagedTenantContainer[] = [];
    /** Logins whose backend is stale. */
    readonly stale = new Set<string>();
    /** Outcome per login; `refreshed` when absent. */
    readonly outcomes = new Map<string, QaapTenantBackendRefreshOutcome>();
    /** Logins whose refresh throws instead of answering. */
    readonly throws = new Set<string>();
    /** Runs inside each refresh, before it answers: the place for "this happened meanwhile" steps. */
    beforeRefresh: (login: string) => void = () => undefined;
    delayMs = 0;
    readonly refreshed: string[] = [];
    readonly paused: string[] = [];
    listCalls = 0;
    private inFlightNow = 0;
    maxInFlight = 0;

    isBackendPerTenantEnabled(): boolean {
        return this.enabled;
    }

    async listManagedTenantContainers(): Promise<QaapManagedTenantContainer[]> {
        this.listCalls += 1;
        return this.containers;
    }

    async describeTenantServingImage(): Promise<{ reference: string; id: string | undefined }> {
        return { reference: 'qaap-theia:test', id: this.imageId };
    }

    async isTenantBackendImageStale(login: string): Promise<boolean | undefined> {
        return this.stale.has(login);
    }

    async refreshStaleTenantBackendInBackground(login: string): Promise<QaapTenantBackendRefreshResult> {
        this.refreshed.push(login);
        this.inFlightNow += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlightNow);
        try {
            this.beforeRefresh(login);
            if (this.delayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, this.delayMs));
            }
            if (this.throws.has(login)) {
                throw new Error('boom');
            }
            const wasPaused = this.containers.some(container => container.tenantLogin === login && container.paused === true);
            return { outcome: this.outcomes.get(login) ?? 'refreshed', wasPaused, phases: {} };
        } finally {
            this.inFlightNow -= 1;
        }
    }

    async pauseTenantBackend(login: string): Promise<boolean> {
        this.paused.push(login);
        return true;
    }
}

class FakeStore {
    readonly records = new Map<string, QaapTenantRuntimeRecord>();

    get(login: string): QaapTenantRuntimeRecord | undefined {
        return this.records.get(login.toLowerCase());
    }
}

class FakeActivity {
    readonly protectedTenants = new Set<string>();
    /** Protected only by an open page. */
    readonly openPages = new Set<string>();

    hasOnlyOpenConnections(login: string): boolean {
        return this.openPages.has(login.toLowerCase());
    }

    isProtected(login: string): boolean {
        return this.protectedTenants.has(login.toLowerCase());
    }
}

describe('QaapTenantBackendImageRefresher', () => {

    const savedEnv: Record<string, string | undefined> = {};
    const savedConsole = { info: console.info, warn: console.warn };
    let logs: string[];
    let docker: FakeOrchestrator;
    let store: FakeStore;
    let activity: FakeActivity;
    let refresher: QaapTenantBackendImageRefresher;

    beforeEach(() => {
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        process.env.QAAP_TENANT_BACKEND_REFRESH = '1';
        logs = [];
        console.info = (line: string): void => { logs.push(line); };
        console.warn = (line: string): void => { logs.push(line); };
        docker = new FakeOrchestrator();
        store = new FakeStore();
        activity = new FakeActivity();
        refresher = new QaapTenantBackendImageRefresher();
        const internals = refresher as unknown as Record<string, unknown>;
        internals.docker = docker;
        internals.store = store;
        internals.activity = activity;
    });

    afterEach(() => {
        console.info = savedConsole.info;
        console.warn = savedConsole.warn;
        for (const key of ENV_KEYS) {
            restoreEnv(key, savedEnv[key]);
        }
    });

    /** One full run: kick it the way the reaper does, then wait for it. */
    async function run(now = NOW): Promise<void> {
        refresher.kick(now);
        await refresher.whenIdle();
    }

    /** A managed backend container of `login`; a frozen one is running and paused, as Docker reports it. */
    function backend(login: string, state: 'running' | 'paused' | 'stopped' = 'running'): void {
        docker.containers.push({
            tenantLogin: login,
            kind: 'backend',
            containerId: `${login}-backend`,
            containerName: `qaap-backend-${login}`,
            running: state !== 'stopped',
            paused: state === 'paused',
        });
    }

    /** A runtime record whose last activity was `idleMs` before `NOW`. */
    function tenant(login: string, idleMs: number, extra: Partial<QaapTenantRuntimeRecord> = {}): void {
        store.records.set(login, {
            tenantLogin: login,
            state: 'idle',
            reaperEnabled: true,
            updatedAt: new Date(NOW).toISOString(),
            lastActivityAt: new Date(NOW - idleMs).toISOString(),
            ...extra,
        } as QaapTenantRuntimeRecord);
    }

    /** Replaces (never mutates) a tenant's record, as the real store does on each write. */
    function patch(login: string, changes: Partial<QaapTenantRuntimeRecord>): void {
        store.records.set(login, { ...store.records.get(login)!, ...changes } as QaapTenantRuntimeRecord);
    }

    /** A running or frozen tenant that is quiet, recently used and stale. */
    function staleTenant(login: string, state: 'running' | 'paused' = 'running', idleMs = HOUR): void {
        backend(login, state);
        tenant(login, idleMs);
        docker.stale.add(login);
    }

    it('does nothing while the flag is off', async () => {
        delete process.env.QAAP_TENANT_BACKEND_REFRESH;
        staleTenant('alice');
        await run();
        expect(docker.listCalls).to.equal(0);
        expect(docker.refreshed).to.deep.equal([]);
    });

    describe('with QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY', () => {

        const since = (ageMs: number): Partial<QaapTenantRuntimeRecord> => ({ staleImageSince: new Date(NOW - ageMs).toISOString() });

        it('refreshes a frozen backend without waiting for the quiet time, but not a running one', async () => {
            staleTenant('alice', 'paused', 5 * MINUTE);
            staleTenant('bob', 'running', 5 * MINUTE);
            await run();
            expect(docker.refreshed, 'off').to.deep.equal([]);
            process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY = '1';
            await run();
            expect(docker.refreshed).to.deep.equal(['alice']);
            expect(docker.paused).to.deep.equal(['alice']);
        });

        it('refreshes under an open page only once the limit is used up, and never under other work', async () => {
            process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY = '1';
            process.env.QAAP_TENANT_KEEP_SERVING_MAX_MS = String(12 * HOUR);
            // Point 1: other work holds an overdue backend up to the absolute cap, so the cap is above the ages used here.
            process.env.QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS = String(24 * HOUR);
            for (const [login, age] of [['recent', 11 * HOUR], ['overdue', 13 * HOUR], ['working', 13 * HOUR]] as const) {
                staleTenant(login, 'running', MINUTE);
                patch(login, since(age));
                activity.protectedTenants.add(login);
            }
            activity.openPages.add('recent').add('overdue');
            await run();
            expect(docker.refreshed).to.deep.equal(['overdue']);
        });
    });

    it('does nothing outside backend-per-tenant mode', async () => {
        docker.enabled = false;
        staleTenant('alice');
        await run();
        expect(docker.listCalls).to.equal(0);
        expect(docker.refreshed).to.deep.equal([]);
    });

    it('refreshes stale running and frozen backends and leaves current ones alone', async () => {
        staleTenant('alice', 'running');
        staleTenant('bob', 'paused');
        backend('carol', 'running');
        tenant('carol', HOUR);
        await run();
        expect(docker.refreshed).to.have.members(['alice', 'bob']);
    });

    it('never refreshes a stopped backend', async () => {
        backend('dave', 'stopped');
        tenant('dave', HOUR);
        docker.stale.add('dave');
        await run();
        expect(docker.refreshed).to.deep.equal([]);
    });

    it('skips tenants that are protected, used within the quiet window, or idle for more than a day', async () => {
        staleTenant('eve');
        activity.protectedTenants.add('eve');
        staleTenant('frank', 'running', 5 * MINUTE);
        staleTenant('grace', 'running', 25 * HOUR);
        await run();
        expect(docker.refreshed).to.deep.equal([]);
    });

    it('skips a tenant whose record is due to be destroyed within the quiet window', async () => {
        staleTenant('hank');
        patch('hank', { destroyAfter: new Date(NOW + 10 * MINUTE).toISOString() });
        await run();
        expect(docker.refreshed).to.deep.equal([]);
    });

    it('orders the refreshes by most recent activity first', async () => {
        staleTenant('a', 'running', 2 * HOUR);
        staleTenant('b', 'running', HOUR);
        staleTenant('c', 'running', 3 * HOUR);
        await run();
        expect(docker.refreshed).to.deep.equal(['b', 'a', 'c']);
    });

    it('refreshes one backend at a time by default', async () => {
        docker.delayMs = 5;
        staleTenant('a');
        staleTenant('b');
        staleTenant('c');
        await run();
        expect(docker.maxInFlight).to.equal(1);
        expect(docker.refreshed).to.have.length(3);
    });

    it('refreshes at most two backends at once when the concurrency is 2, and clamps larger values to 2', async () => {
        process.env.QAAP_TENANT_BACKEND_REFRESH_CONCURRENCY = '2';
        docker.delayMs = 10;
        staleTenant('a');
        staleTenant('b');
        staleTenant('c');
        staleTenant('d');
        await run();
        expect(docker.maxInFlight).to.equal(2);
        expect(docker.refreshed).to.have.length(4);

        process.env.QAAP_TENANT_BACKEND_REFRESH_CONCURRENCY = '9';
        docker = new FakeOrchestrator();
        (refresher as unknown as Record<string, unknown>).docker = docker;
        docker.delayMs = 10;
        staleTenant('a');
        staleTenant('b');
        staleTenant('c');
        await run();
        expect(docker.maxInFlight).to.equal(2);
    });

    it('starts nothing new while a run is in flight', async () => {
        docker.delayMs = 10;
        staleTenant('a');
        refresher.kick(NOW);
        refresher.kick(NOW);
        await refresher.whenIdle();
        expect(docker.refreshed).to.deep.equal(['a']);
    });

    it('freezes a refreshed backend again when it was frozen and nobody used the tenant meanwhile', async () => {
        staleTenant('bob', 'paused');
        await run();
        expect(docker.refreshed).to.deep.equal(['bob']);
        expect(docker.paused).to.deep.equal(['bob']);
        expect(logs.some(line => line.startsWith('[qaap-tenant] backend refresh bob refreshed') && line.endsWith('restored=paused'))).to.equal(true);
    });

    it('leaves a refreshed backend that was running running', async () => {
        staleTenant('alice', 'running');
        await run();
        expect(docker.paused).to.deep.equal([]);
        expect(logs.some(line => line.includes('alice refreshed') && line.endsWith('restored=running'))).to.equal(true);
    });

    it('does not freeze a frozen backend whose refresh was deferred or failed', async () => {
        staleTenant('bob', 'paused');
        docker.outcomes.set('bob', 'deferred');
        await run();
        staleTenant('carol', 'paused');
        docker.outcomes.set('carol', 'failed');
        await run();
        expect(docker.paused).to.deep.equal([]);
    });

    it('does not freeze a backend whose tenant was used during the refresh', async () => {
        staleTenant('bob', 'paused');
        docker.beforeRefresh = (login: string): void => {
            patch(login, { lastActivityAt: new Date(NOW).toISOString() });
        };
        await run();
        expect(docker.paused).to.deep.equal([]);
    });

    it('does not freeze a backend whose tenant became protected during the refresh', async () => {
        staleTenant('bob', 'paused');
        docker.beforeRefresh = (login: string): void => {
            activity.protectedTenants.add(login);
        };
        await run();
        expect(docker.paused).to.deep.equal([]);
    });

    it('reports a tenant as refreshing only while its refresh runs', async () => {
        staleTenant('alice');
        let during = false;
        docker.beforeRefresh = (login: string): void => {
            during = refresher.isRefreshing(login);
        };
        await run();
        expect(during).to.equal(true);
        expect(refresher.isRefreshing('alice')).to.equal(false);
    });

    it('answers a thrown refresh as a failure and carries on with the other tenants', async () => {
        staleTenant('alice');
        staleTenant('bob');
        docker.throws.add('alice');
        await run();
        expect(docker.refreshed).to.have.members(['alice', 'bob']);
        expect(logs.some(line => line.includes('backend refresh alice failed'))).to.equal(true);
        expect(logs.some(line => line.includes('backend refresh bob refreshed'))).to.equal(true);
    });

    it('backs a failed tenant off for a growing wait that ends, instead of giving up (point 2)', async () => {
        process.env.QAAP_TENANT_BACKEND_REFRESH_ACTIVE_WITHIN_MS = String(72 * HOUR);
        staleTenant('alice');
        docker.outcomes.set('alice', 'failed');
        await run(NOW);                 // failure 1: waits 5 min
        await run(NOW + MINUTE);        // still waiting
        expect(docker.refreshed).to.have.length(1);
        await run(NOW + 6 * MINUTE);    // failure 2: waits 10 min
        expect(docker.refreshed).to.have.length(2);
        await run(NOW + 24 * HOUR);     // long after: tried again, not given up
        expect(docker.refreshed).to.have.length(3);
        docker.outcomes.delete('alice');
        await run(NOW + 25 * HOUR);
        expect(docker.refreshed).to.have.length(4);
        expect(logs.some(line => line.includes('backend refresh alice skipped backoff'))).to.equal(true);
    });

    it('retries a backed-off tenant at once once the serving image changes (point 2)', async () => {
        staleTenant('alice');
        docker.outcomes.set('alice', 'failed');
        await run(NOW);
        await run(NOW + MINUTE);
        expect(docker.refreshed).to.have.length(1);
        docker.outcomes.delete('alice');
        docker.imageId = 'sha256:v2';
        await run(NOW + MINUTE);
        expect(docker.refreshed).to.have.length(2);
    });

    it('opens the circuit when three different tenants fail in a row, then one trial after a cooldown (point 2)', async () => {
        process.env.QAAP_TENANT_BACKEND_REFRESH_ACTIVE_WITHIN_MS = String(72 * HOUR);
        staleTenant('a', 'running', HOUR);
        staleTenant('b', 'running', 2 * HOUR);
        staleTenant('c', 'running', 3 * HOUR);
        staleTenant('d', 'running', 4 * HOUR);
        for (const login of ['a', 'b', 'c']) {
            docker.outcomes.set(login, 'failed');
        }
        await run(NOW);
        expect(docker.refreshed).to.deep.equal(['a', 'b', 'c']);
        expect(logs.some(line => line.includes('backend refresh run aborted: circuit open'))).to.equal(true);
        await run(NOW + MINUTE);
        expect(docker.refreshed).to.have.length(3);
        // The failures are over: after the cooldown one trial runs, and its success closes the circuit.
        for (const login of ['a', 'b', 'c']) {
            docker.outcomes.delete(login);
        }
        await run(NOW + 2 * HOUR);
        expect(docker.refreshed.length).to.be.greaterThan(3);
        expect(logs.some(line => line.includes('half-open'))).to.equal(true);
        await run(NOW + 2 * HOUR + MINUTE);
        expect(docker.refreshed).to.include('d');
    });

    it('resets the consecutive failure count on a success, so the circuit stays closed', async () => {
        for (const login of ['a', 'b', 'c', 'd', 'e']) {
            staleTenant(login, 'running', HOUR);
        }
        docker.outcomes.set('a', 'failed');
        docker.outcomes.set('b', 'failed');
        docker.outcomes.set('d', 'failed');
        docker.outcomes.set('e', 'failed');
        await run();
        expect(docker.refreshed).to.have.length(5);
        expect(logs.some(line => line.includes('circuit open'))).to.equal(false);
    });

    it('an open download protects an overdue backend only until the absolute cap (point 1)', async () => {
        process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY = '1';
        staleTenant('alice', 'running', HOUR);
        const since = (age: number): Partial<QaapTenantRuntimeRecord> => ({ staleImageSince: new Date(NOW - age).toISOString() });
        tenant('alice', HOUR, since(3 * HOUR));
        activity.protectedTenants.add('alice');
        await run();
        expect(docker.refreshed).to.deep.equal([]);
        tenant('alice', HOUR, since(13 * HOUR));
        await run();
        expect(docker.refreshed).to.deep.equal(['alice']);
    });

    it('stays silent when nothing is stale, even for protected tenants on the current image', async () => {
        staleTenant('carol', 'running');
        docker.stale.delete('carol');
        activity.protectedTenants.add('carol');
        await run();
        expect(docker.refreshed).to.deep.equal([]);
        expect(logs.filter(line => line.includes('backend refresh'))).to.deep.equal([]);
    });

    it('logs the skip reason only for stale tenants', async () => {
        staleTenant('erin', 'running');
        activity.protectedTenants.add('erin');
        await run();
        expect(docker.refreshed).to.deep.equal([]);
        expect(logs.some(line => line.includes('backend refresh erin skipped protected'))).to.equal(true);
    });

    it('logs one line per refreshed tenant with its phases and restoration', async () => {
        staleTenant('bob', 'paused');
        await run();
        const line = logs.find(entry => entry.includes('backend refresh bob refreshed'));
        expect(line).to.match(/^\[qaap-tenant\] backend refresh bob refreshed \d+ms phases=- restored=paused$/);
        expect(logs.some(entry => entry.startsWith('[qaap-tenant] backend refresh run start stale=1 candidates=1 concurrency=1 image=qaap-theia:test id=sha256:v1'))).to.equal(true);
        expect(logs.some(entry => entry.startsWith('[qaap-tenant] backend refresh run done refreshed=1 current=0 skipped=0 deferred=0 failed=0'))).to.equal(true);
    });
});

function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}
