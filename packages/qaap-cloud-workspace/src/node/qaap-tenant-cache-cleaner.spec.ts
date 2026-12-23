// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_TENANT_CACHE_IDLE_MS, QaapTenantCacheCleaner } from './qaap-tenant-cache-cleaner';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';

describe('QaapTenantCacheCleaner', () => {

    const NOW = Date.parse('2026-12-24T00:00:00Z');
    const ago = (ms: number): string => new Date(NOW - ms).toISOString();
    const LONG = ago(QAAP_TENANT_CACHE_IDLE_MS + 1000);

    const setup = (records: Record<string, object>, options: { alive?: object[]; protectedLogin?: string; without?: string; fail?: string } = {}):
        { cleaner: QaapTenantCacheCleaner; cleared: string[]; store: Map<string, any>; onClear: { run?: (login: string) => void } } => {
        const store = new Map<string, any>(Object.entries(records).map(([tenantLogin, record]) => [tenantLogin, { tenantLogin, ...record }]));
        const cleared: string[] = [];
        const onClear: { run?: (login: string) => void } = {};
        class TestCleaner extends QaapTenantCacheCleaner {
            protected override async hasCaches(tenantLogin: string): Promise<boolean> {
                return tenantLogin !== options.without;
            }
        }
        const cleaner = new TestCleaner();
        Object.assign(cleaner, {
            store: {
                list: () => [...store.values()],
                get: (login: string) => store.get(login),
                setState: (login: string, state: string, patch: object) => store.set(login, { ...store.get(login), ...patch, state }),
            },
            activity: { isProtected: (login: string) => login === options.protectedLogin },
            docker: {
                listManagedTenantContainers: async () => options.alive ?? [],
                clearTenantCaches: async (login: string) => {
                    if (login === options.fail) {
                        throw new Error('no docker');
                    }
                    cleared.push(login);
                    onClear.run?.(login);
                },
            },
        });
        return { cleaner, cleared, store, onClear };
    };

    it('empties only the caches of accounts that are asleep and unused for two weeks', async () => {
        const { cleaner, cleared } = setup({
            idle: { state: 'destroyed', lastActivityAt: LONG },
            stopped: { state: 'stopped', lastActivityAt: LONG },
            recent: { state: 'destroyed', lastActivityAt: ago(QAAP_TENANT_CACHE_IDLE_MS - 1000) },
            active: { state: 'active', lastActivityAt: LONG },
            undated: { state: 'destroyed' },
            leased: { state: 'stopped', lastActivityAt: LONG },
            frozen: { state: 'stopped', lastActivityAt: LONG },
            empty: { state: 'stopped', lastActivityAt: LONG },
        }, { alive: [{ tenantLogin: 'frozen', running: false, paused: true }], protectedLogin: 'leased', without: 'empty' });
        await cleaner.clean(NOW);
        expect(cleared).to.deep.equal(['idle', 'stopped']);
    });

    it('cleans once, and again only after the owner used the account', async () => {
        const { cleaner, cleared, store } = setup({ alice: { state: 'destroyed', lastActivityAt: LONG } });
        await cleaner.clean(NOW);
        await cleaner.clean(NOW + 1000);
        expect(cleared).to.deep.equal(['alice']);
        expect(store.get('alice').state).to.equal('destroyed');
        store.set('alice', { ...store.get('alice'), lastActivityAt: new Date(NOW + 5000).toISOString() });
        await cleaner.clean(NOW + 5000 + QAAP_TENANT_CACHE_IDLE_MS);
        expect(cleared).to.deep.equal(['alice', 'alice']);
    });

    it('skips an owner who came back meanwhile, and a failure does not stop the others', async () => {
        const { cleaner, cleared, store, onClear } = setup({
            broken: { state: 'stopped', lastActivityAt: LONG },
            first: { state: 'stopped', lastActivityAt: LONG },
            back: { state: 'stopped', lastActivityAt: LONG },
        }, { fail: 'broken' });
        onClear.run = () => store.set('back', { tenantLogin: 'back', state: 'active', lastActivityAt: ago(0) });
        const warn = console.warn;
        console.warn = () => undefined;
        try {
            await cleaner.clean(NOW);
        } finally {
            console.warn = warn;
        }
        expect(cleared).to.deep.equal(['first']);
        expect(store.get('broken').cachesClearedAt).to.equal(undefined);
    });

    it('mounts only the data of that account, offline, and always removes its container', async () => {
        const saved = process.env.QAAP_TENANT_CONFIG_ROOT;
        process.env.QAAP_TENANT_CONFIG_ROOT = '/srv/users';
        const created: any[] = [];
        let removed = 0;
        class TestOrchestrator extends QaapDockerOrchestrator {
            status = 0;
            protected override async getDocker(): Promise<never> {
                return {
                    createContainer: async (options: object) => {
                        created.push(options);
                        return {
                            start: async () => undefined, wait: async () => ({ StatusCode: this.status }),
                            logs: async () => 'denied', remove: async () => { removed++; },
                        };
                    },
                } as never;
            }
            override getTenantImage(): string {
                return 'image';
            }
        }
        try {
            const orchestrator = new TestOrchestrator();
            await orchestrator.clearTenantCaches('alice');
            const [{ HostConfig, Entrypoint }] = created;
            expect(HostConfig.Mounts.map((mount: any) => `${String(mount.Source).replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')}:${mount.Target}`)).to.deep.equal(['/srv/users/alice:/tenant']);
            expect([HostConfig.NetworkMode, HostConfig.ReadonlyRootfs, HostConfig.CapDrop]).to.deep.equal(['none', true, ['ALL']]);
            expect(Entrypoint.slice(2)).to.deep.equal(['find', '-P', '/tenant/.qaap-agent-storage/cache', '-xdev', '-mindepth', '1', '-delete']);
            orchestrator.status = 1;
            const failure = await orchestrator.clearTenantCaches('alice').then(() => undefined, error => error as Error);
            expect(failure?.message).to.contain('denied');
            expect(removed).to.equal(2);
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_TENANT_CONFIG_ROOT;
            } else {
                process.env.QAAP_TENANT_CONFIG_ROOT = saved;
            }
        }
    });
});
