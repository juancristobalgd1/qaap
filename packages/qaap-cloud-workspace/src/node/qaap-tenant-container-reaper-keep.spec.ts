// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTenantContainerReaper } from './qaap-tenant-container-reaper';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapTenantRuntimeMetrics } from './qaap-tenant-runtime-metrics';
import { QaapTenantHostMemory } from './qaap-tenant-host-memory';
import type { QaapTenantRuntimePatch, QaapTenantRuntimeRecord } from './qaap-tenant-runtime-store';
import type { QaapTenantRuntimeState } from '../common/qaap-cloud-api-types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse('2026-01-01T00:00:00Z');

class MemoryStore {
    readonly records = new Map<string, QaapTenantRuntimeRecord>();
    get(login: string): QaapTenantRuntimeRecord | undefined { return this.records.get(login); }
    list(): QaapTenantRuntimeRecord[] { return [...this.records.values()]; }
    touch(login: string, _reason: string, at: number): void {
        this.setState(login, this.get(login)?.state ?? 'active', { lastActivityAt: new Date(at).toISOString() });
    }
    setState(login: string, state: QaapTenantRuntimeState, patch: QaapTenantRuntimePatch = {}): QaapTenantRuntimeRecord {
        const record = { reaperEnabled: true, updatedAt: '', ...this.get(login), ...patch, tenantLogin: login, state };
        this.records.set(login, record);
        return record;
    }
}

/** A host with fake Docker: a paused or running backend holds `BACKEND_MB` until it is stopped. */
const BACKEND_MB = 350;
class Host {
    readonly store = new MemoryStore();
    readonly states = new Map<string, 'running' | 'paused' | 'exited'>();
    readonly workers = new Set<string>();
    readonly stopped: string[] = [];
    readonly paused: string[] = [];
    totalMb = 23 * 1024;
    daemonMb = 23 * 1024;
    /** Memory used by everything that is not a tenant backend. */
    otherMb = 3 * 1024;
    planPauseMinutes = 30;
    cloudAccess = true;
    stale = false;
    refresherEnabled = false;
    readable = true;
    busy: { busy: boolean; runningTasks: number } | undefined = { busy: false, runningTasks: 0 };
    pauseError: Error | undefined;
    stopError: Error | undefined;
    /** What happens elsewhere while a stop is awaited. */
    afterStop: (() => void) | undefined;

    add(login: string, idle: number, state: 'running' | 'paused' | 'exited' = 'running'): void {
        this.states.set(login, state);
        this.store.setState(login, state === 'paused' ? 'idle' : 'active', { lastActivityAt: new Date(T0 - idle).toISOString() });
    }

    availableMb(): number {
        return this.totalMb - this.otherMb - BACKEND_MB * [...this.states.values()].filter(state => state !== 'exited').length;
    }

    /** A new reaper over the same containers and records, as after a control plane restart. */
    reaper(): QaapTenantContainerReaper {
        const docker = {
            isEnabled: () => true,
            listManagedTenantContainers: async () => [...this.states].flatMap(([tenantLogin, state]) => [
                { tenantLogin, kind: 'backend', containerId: `b-${tenantLogin}`, running: state === 'running', paused: state === 'paused' },
                ...(this.workers.has(tenantLogin) ? [{ tenantLogin, kind: 'worker', containerId: `w-${tenantLogin}`, running: true }] : []),
            ]),
            localDockerMemoryTotal: async () => this.daemonMb * 1024 * 1024,
            probeTenantBackendBusy: async () => this.busy,
            isTenantBackendImageStale: async () => this.stale,
            pauseTenantBackend: async (login: string) => {
                if (this.pauseError) { throw this.pauseError; }
                this.states.set(login, 'paused');
                this.paused.push(login);
                return true;
            },
            stopTenantContainer: async (login: string) => { this.workers.delete(login); },
            stopTenantRuntime: async (login: string) => {
                if (this.stopError) { throw this.stopError; }
                this.states.set(login, 'exited');
                this.workers.delete(login);
                this.stopped.push(login);
                this.afterStop?.();
            },
            destroyTenantRuntime: async () => undefined,
            retryDeferredTenantBackendRecreations: async () => undefined,
            reconcileTenantRuntimes: async () => undefined,
        };
        const memory = new QaapTenantHostMemory();
        (memory as any).readMeminfo = async () => {
            if (!this.readable) { throw new Error('ENOENT'); }
            return `MemTotal: ${this.totalMb * 1024} kB\nMemFree: 1 kB\nMemAvailable: ${this.availableMb() * 1024} kB\n`;
        };
        const activity = new QaapTenantActivityTracker();
        const reaper = new QaapTenantContainerReaper();
        Object.assign(activity, { store: this.store });
        Object.assign(reaper, {
            docker, activity, store: this.store, hostMemory: memory, metrics: new QaapTenantRuntimeMetrics(),
            billing: {
                getEntitlements: async () => ({ idlePauseMinutes: this.planPauseMinutes }),
                hasCloudAccess: async () => this.cloudAccess,
            },
            refresher: { isEnabled: () => this.refresherEnabled, isRefreshing: () => false, kick: () => undefined },
        });
        return reaper;
    }
}

describe('Qaap tenant container reaper: keeping idle backends frozen', () => {
    const saved = { ...process.env };
    const originalInfo = console.info;
    const originalWarn = console.warn;

    beforeEach(() => {
        process.env.QAAP_TENANT_REAPER_ENABLED = '1';
        process.env.QAAP_TENANT_IDLE_TIMEOUT_MS = String(6 * HOUR);
        process.env.QAAP_TENANT_PAUSE_AFTER_MS = String(30 * MINUTE);
        process.env.QAAP_TENANT_DESTROY_AFTER_MS = String(24 * HOUR);
        delete process.env.QAAP_TENANT_PAUSED_MIN_FREE_MB;
        console.info = console.warn = () => undefined;
    });

    afterEach(() => {
        process.env = { ...saved };
        console.info = originalInfo;
        console.warn = originalWarn;
    });

    it('pauses a plan whose idle pause equals the idle timeout instead of stopping it', async () => {
        const host = new Host();
        host.planPauseMinutes = 360;
        host.add('pro', 6 * HOUR - MINUTE);
        host.workers.add('pro');
        const reaper = host.reaper();
        await reaper.sweep(T0);
        expect([host.states.get('pro'), host.workers.size]).to.deep.equal(['running', 1]);
        await reaper.sweep(T0 + MINUTE);
        expect([host.states.get('pro'), host.workers.size, host.stopped, host.store.get('pro')?.state])
            .to.deep.equal(['paused', 0, [], 'idle']);
    });

    it('keeps a paused backend past the idle timeout and stops it after the retention', async () => {
        const host = new Host();
        host.add('alice', 7 * HOUR, 'paused');
        const reaper = host.reaper();
        await reaper.sweep(T0);
        expect(host.stopped).to.deep.equal([]);
        await reaper.sweep(T0 + 17 * HOUR);
        expect([host.stopped, host.store.get('alice')?.state]).to.deep.equal([['alice'], 'stopped']);
    });

    it('stops on the idle timeout, as before, whenever the host memory cannot be trusted or keeping is off', async () => {
        const cases: Array<(host: Host) => void> = [
            host => host.readable = false,
            // Another machine than the daemon's (remote node, VM).
            host => host.daemonMb = 64 * 1024,
            () => process.env.QAAP_TENANT_PAUSED_MIN_FREE_MB = '0',
            () => process.env.QAAP_TENANT_PAUSE_AFTER_MS = '0',
            host => host.cloudAccess = false,
            host => host.stale = true,
            host => host.pauseError = new Error('cgroup freezer'),
            // Never answered twice in a row.
            host => host.busy = undefined,
        ];
        for (const [index, arrange] of cases.entries()) {
            const env = { ...process.env };
            const host = new Host();
            host.planPauseMinutes = 360;
            arrange(host);
            host.add('alice', 7 * HOUR);
            const reaper = host.reaper();
            await reaper.sweep(T0);
            await reaper.sweep(T0 + MINUTE);
            expect(host.stopped, `case ${index}`).to.deep.equal(['alice']);
            process.env = env;
        }
    });

    it('keeps a stale backend when the refresher will update it', async () => {
        const host = new Host();
        host.stale = host.refresherEnabled = true;
        host.add('alice', 7 * HOUR, 'paused');
        await host.reaper().sweep(T0);
        expect(host.stopped).to.deep.equal([]);
    });

    it('never pauses or stops a backend that still has work', async () => {
        const host = new Host();
        host.busy = { busy: true, runningTasks: 1 };
        host.add('alice', 7 * HOUR);
        await host.reaper().sweep(T0);
        expect([host.states.get('alice'), host.paused, host.stopped, host.store.get('alice')?.state])
            .to.deep.equal(['running', [], [], 'active']);
    });

    it('caps 30 idle tenants on a 23 GB host, dropping the least recently used', async () => {
        const host = new Host();
        for (let i = 0; i < 30; i++) {
            host.add(`t${i}`, 2 * HOUR + i * MINUTE, 'paused');
        }
        await host.reaper().sweep(T0);
        expect(host.stopped).to.deep.equal(['t29', 't28', 't27', 't26', 't25', 't24', 't23']);
        expect(host.availableMb()).to.be.greaterThan(host.totalMb / 4);
    });

    it('frees paused backends between sweeps until the floor holds, oldest first, after a restart too', async () => {
        const host = new Host();
        for (let i = 0; i < 10; i++) {
            host.add(`t${i}`, HOUR + i * MINUTE, 'paused');
        }
        const reaper = host.reaper();
        await reaper.relieveMemoryPressure(T0);
        expect(host.stopped).to.deep.equal([]);
        // Memory fills up: only two backends' worth above what is needed is missing.
        host.otherMb += host.availableMb() - host.totalMb / 4 + 2 * BACKEND_MB - 10;
        await host.reaper().relieveMemoryPressure(T0);
        expect(host.stopped).to.deep.equal(['t9', 't8']);
        // Something else eats the whole host: every paused backend goes, running ones stay.
        host.add('busy', 0);
        host.otherMb = host.totalMb - 4000;
        await host.reaper().relieveMemoryPressure(T0);
        expect(host.stopped).to.have.length(10);
        expect(host.states.get('busy')).to.equal('running');
    });

    it('never evicts a tenant who came back while an earlier one was being stopped', async () => {
        const host = new Host();
        host.add('oldest', 5 * HOUR, 'paused');
        host.add('returning', 4 * HOUR, 'paused');
        host.add('newest', 3 * HOUR, 'paused');
        host.otherMb = 23 * 1024 - 5 * 1024;
        host.afterStop = () => host.states.set('returning', 'running');
        await host.reaper().relieveMemoryPressure(T0);
        expect(host.stopped).to.deep.equal(['oldest', 'newest']);
        expect(host.states.get('returning')).to.equal('running');
    });

    it('does not evict a protected tenant and carries on after a docker error', async () => {
        const host = new Host();
        host.add('old', 2 * HOUR, 'paused');
        host.add('new', HOUR, 'paused');
        host.otherMb = host.totalMb - 4000;
        host.store.setState('old', 'idle', { protectedUntil: new Date(T0 + HOUR).toISOString() });
        host.stopError = new Error('unpause failed');
        const reaper = host.reaper();
        await reaper.relieveMemoryPressure(T0);
        expect([host.stopped, host.store.get('new')?.lastError]).to.deep.equal([[], 'unpause failed']);
        host.stopError = undefined;
        await reaper.relieveMemoryPressure(T0);
        expect(host.stopped).to.deep.equal(['new']);
    });

    it('stops everything expired after a clock jump and keeps everything when the clock goes back', async () => {
        const host = new Host();
        host.add('alice', HOUR, 'paused');
        const reaper = host.reaper();
        await reaper.sweep(T0 - 48 * HOUR);
        expect(host.stopped).to.deep.equal([]);
        await reaper.sweep(T0 + 48 * HOUR);
        expect(host.stopped).to.deep.equal(['alice']);
    });
});
