// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapCloudWorkspaceSummary } from '../common/qaap-cloud-api-types';
import { QaapCloudWorkspaceStore } from './qaap-cloud-workspace-store';

class SqliteTestCloudWorkspaceStore extends QaapCloudWorkspaceStore {
    protected override readonly storePath: string;
    protected override readonly sqlitePath: string;

    constructor(storePath: string, sqlitePath: string) {
        super();
        this.storePath = storePath;
        this.sqlitePath = sqlitePath;
    }

    sqlite(): QaapSqliteStore {
        return this.getSqliteStore();
    }
}

describe('QaapCloudWorkspaceStore SQLite single-row persistence', () => {

    let tmpDir: string;
    let legacyPath: string;
    let sqlitePath: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cloud-ws-store-'));
        legacyPath = path.join(tmpDir, 'cloud-workspaces.json');
        sqlitePath = path.join(tmpDir, 'cloud-workspaces.sqlite');
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('persists ensure, ensureWithContainer, and updatePreviewPort across reloads with owner isolation', async () => {
        const store = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);

        const aliceFirst = await store.ensure({ repoKey: 'acme/app', workspaceUri: 'file:///ws/alice/app' }, 'alice');
        const bobFirst = await store.ensure({ repoKey: 'acme/app', workspaceUri: 'file:///ws/bob/app' }, 'bob');
        const anonFirst = await store.ensure({ repoKey: 'acme/shared', workspaceUri: 'file:///ws/shared' });

        expect(aliceFirst.id).to.not.equal(bobFirst.id);

        const aliceUpdated = await store.ensure({ repoKey: 'acme/app', workspaceUri: 'file:///ws/alice/app-v2' }, 'alice');
        expect(aliceUpdated.id).to.equal(aliceFirst.id);
        expect(aliceUpdated.workspaceUri).to.equal('file:///ws/alice/app-v2');
        expect(aliceUpdated.status).to.equal('ready');

        const bobContainer = await store.ensureWithContainer(
            { repoKey: 'acme/app' },
            { containerRef: 'ctr-bob-1', status: 'ready', provider: 'docker' },
            'bob',
        );
        expect(bobContainer.id).to.equal(bobFirst.id);
        expect(bobContainer.containerRef).to.equal('ctr-bob-1');
        expect(bobContainer.provider).to.equal('docker');

        const newContainer = await store.ensureWithContainer(
            { repoKey: 'acme/worker', workspaceUri: 'file:///ws/bob/worker' },
            { containerRef: 'ctr-worker', status: 'provisioning', provider: 'docker' },
            'bob',
        );
        expect(newContainer.status).to.equal('provisioning');

        expect(await store.updatePreviewPort('acme/app', 4173, 'alice')).to.equal(true);
        expect(await store.updatePreviewPort('acme/missing', 4173, 'alice')).to.equal(false);
        expect(await store.updatePreviewPort('acme/shared', 8080)).to.equal(true);

        const reloaded = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const aliceList = await reloaded.list('alice');
        const bobList = await reloaded.list('bob');
        const allList = await reloaded.list();

        expect(aliceList).to.have.length(1);
        expect(aliceList[0]).to.include({
            id: aliceFirst.id,
            repoKey: 'acme/app',
            workspaceUri: 'file:///ws/alice/app-v2',
            previewPort: 4173,
            ownerLogin: 'alice',
        });

        expect(bobList).to.have.length(2);
        const bobApp = bobList.find(w => w.repoKey === 'acme/app');
        expect(bobApp).to.include({
            id: bobFirst.id,
            containerRef: 'ctr-bob-1',
            provider: 'docker',
            status: 'ready',
        });
        expect(bobApp?.previewPort).to.equal(undefined);

        const anonReloaded = allList.find(w => w.id === anonFirst.id);
        expect(anonReloaded?.previewPort).to.equal(8080);

        // Updating on the fresh instance reuses the existing row id without duplicating.
        const aliceAgain = await reloaded.ensure({ repoKey: 'acme/app' }, 'alice');
        expect(aliceAgain.id).to.equal(aliceFirst.id);
        expect(aliceAgain.previewPort).to.equal(4173);
        expect(await reloaded.list('alice')).to.have.length(1);
    });

    it('migrates legacy JSON state and updates migrated rows via set() without replace()', async () => {
        const legacyData: Record<string, QaapCloudWorkspaceSummary> = {
            cw_legacy_1: {
                id: 'cw_legacy_1',
                repoKey: 'acme/legacy-one',
                status: 'ready',
                provider: 'local-sandbox',
                workspaceUri: 'file:///ws/legacy-one',
                lastOpenedAt: '2026-01-01T00:00:00.000Z',
                ownerLogin: 'alice',
            },
            cw_legacy_2: {
                id: 'cw_legacy_2',
                repoKey: 'acme/legacy-two',
                status: 'ready',
                provider: 'local-sandbox',
                workspaceUri: 'file:///ws/legacy-two',
                lastOpenedAt: '2026-01-02T00:00:00.000Z',
                ownerLogin: 'bob',
            },
        };
        fs.writeFileSync(legacyPath, JSON.stringify(legacyData), 'utf8');

        const store = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const initial = await store.list();
        expect(initial.map(w => w.id)).to.deep.equal(['cw_legacy_2', 'cw_legacy_1']);

        const sqlite = store.sqlite();
        let replaceCalls = 0;
        const setKeys: string[] = [];
        const origReplace = sqlite.replace.bind(sqlite);
        const origSet = sqlite.set.bind(sqlite);
        sqlite.replace = ((entries: readonly (readonly [string, unknown])[]) => {
            replaceCalls++;
            return origReplace(entries);
        }) as typeof sqlite.replace;
        sqlite.set = ((key: string, value: unknown) => {
            setKeys.push(key);
            return origSet(key, value);
        }) as typeof sqlite.set;

        expect(await store.updatePreviewPort('acme/legacy-one', 5173, 'alice')).to.equal(true);
        expect(replaceCalls).to.equal(0);
        expect(setKeys).to.deep.equal(['cw_legacy_1']);

        const reloaded = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        expect((await reloaded.list('alice'))[0].previewPort).to.equal(5173);
        expect((await reloaded.list('bob'))[0].id).to.equal('cw_legacy_2');
    });

    it('retries the legacy JSON import after a transient failure', async () => {
        fs.writeFileSync(legacyPath, JSON.stringify({
            cw_legacy_3: {
                id: 'cw_legacy_3',
                repoKey: 'acme/legacy-three',
                status: 'ready',
                provider: 'local-sandbox',
                lastOpenedAt: '2026-01-03T00:00:00.000Z',
                ownerLogin: 'alice',
            },
        }), 'utf8');

        const store = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const sqlite = store.sqlite();
        const origMigrate: typeof sqlite.migrateLegacy = sqlite.migrateLegacy.bind(sqlite);
        let shouldFail = true;
        sqlite.migrateLegacy = (<T>(loader: (raw: string) => Iterable<readonly [string, T]>, sourcePath?: string): void => {
            if (shouldFail) {
                shouldFail = false;
                throw new Error('simulated SQLITE_BUSY');
            }
            origMigrate(loader, sourcePath);
        }) as typeof sqlite.migrateLegacy;

        expect(await store.list('alice')).to.deep.equal([]);
        expect((await store.list('alice')).map(w => w.id)).to.deep.equal(['cw_legacy_3']);
    });

    it('writes only the 1 changed row via set() and never calls replace() on steady-state updates', async () => {
        const store = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const createdIds: string[] = [];
        for (let i = 0; i < 25; i++) {
            const owner = `user-${i % 5}`;
            const row = await store.ensure({ repoKey: `acme/repo-${i}`, workspaceUri: `file:///ws/${i}` }, owner);
            createdIds.push(row.id);
        }

        const sqlite = store.sqlite();
        let replaceCalls = 0;
        let listCalls = 0;
        const setKeys: string[] = [];
        const origReplace = sqlite.replace.bind(sqlite);
        const origSet = sqlite.set.bind(sqlite);
        const origList = sqlite.list.bind(sqlite);

        sqlite.replace = ((entries: readonly (readonly [string, unknown])[]) => {
            replaceCalls++;
            return origReplace(entries);
        }) as typeof sqlite.replace;
        sqlite.set = ((key: string, value: unknown) => {
            setKeys.push(key);
            return origSet(key, value);
        }) as typeof sqlite.set;
        sqlite.list = (() => {
            listCalls++;
            return origList();
        }) as typeof sqlite.list;

        await store.ensure({ repoKey: 'acme/repo-7', workspaceUri: 'file:///ws/7-updated' }, 'user-2');
        expect(replaceCalls).to.equal(0);
        expect(listCalls).to.equal(0);
        expect(setKeys).to.deep.equal([createdIds[7]]);

        await store.ensureWithContainer(
            { repoKey: 'acme/repo-12' },
            { containerRef: 'ctr-12', status: 'ready', provider: 'docker' },
            'user-2',
        );
        expect(replaceCalls).to.equal(0);
        expect(listCalls).to.equal(0);
        expect(setKeys).to.deep.equal([createdIds[7], createdIds[12]]);

        expect(await store.updatePreviewPort('acme/repo-3', 3001, 'user-3')).to.equal(true);
        expect(replaceCalls).to.equal(0);
        expect(listCalls).to.equal(0);
        expect(setKeys).to.deep.equal([createdIds[7], createdIds[12], createdIds[3]]);

        // Missing workspace does not write anything.
        expect(await store.updatePreviewPort('acme/does-not-exist', 3002, 'user-3')).to.equal(false);
        expect(replaceCalls).to.equal(0);
        expect(setKeys).to.have.length(3);

        const reloaded = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const all = await reloaded.list();
        expect(all).to.have.length(25);
        expect(all.find(w => w.id === createdIds[7])?.workspaceUri).to.equal('file:///ws/7-updated');
        expect(all.find(w => w.id === createdIds[12])?.containerRef).to.equal('ctr-12');
        expect(all.find(w => w.id === createdIds[3])?.previewPort).to.equal(3001);
    });

    it('reads authoritative SQLite state when another instance modifies or replaces a row', async () => {
        const storeA = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const storeB = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);

        const initial = await storeA.ensure({ repoKey: 'acme/collab', workspaceUri: 'file:///ws/collab' }, 'alice');
        expect(await storeB.updatePreviewPort('acme/collab', 9000, 'alice')).to.equal(true);

        // storeA has the cached id, but reads fresh state inside the transaction so previewPort is preserved.
        const afterEnsure = await storeA.ensure({ repoKey: 'acme/collab' }, 'alice');
        expect(afterEnsure.id).to.equal(initial.id);
        expect(afterEnsure.previewPort).to.equal(9000);

        // Simulate external delete + recreation under a new row id.
        storeB.sqlite().delete(initial.id);
        const replacement: QaapCloudWorkspaceSummary = {
            id: 'cw_replaced_externally',
            repoKey: 'acme/collab',
            status: 'ready',
            provider: 'local-sandbox',
            workspaceUri: 'file:///ws/collab-new',
            lastOpenedAt: new Date().toISOString(),
            ownerLogin: 'alice',
        };
        storeB.sqlite().set(replacement.id, replacement);

        expect(await storeA.updatePreviewPort('acme/collab', 9001, 'alice')).to.equal(true);
        const reloaded = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const aliceRows = await reloaded.list('alice');
        expect(aliceRows).to.have.length(1);
        expect(aliceRows[0].id).to.equal('cw_replaced_externally');
        expect(aliceRows[0].previewPort).to.equal(9001);
    });

    it('recovers cleanly after a failed SQLite set() without partial writes or stale cache', async () => {
        const store = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        const existing = await store.ensure({ repoKey: 'acme/existing' }, 'alice');

        const sqlite = store.sqlite();
        const origSet = sqlite.set.bind(sqlite);
        let shouldFail = true;
        sqlite.set = ((key: string, value: unknown) => {
            if (shouldFail) {
                throw new Error('simulated SQLITE_BUSY');
            }
            return origSet(key, value);
        }) as typeof sqlite.set;

        let caught: Error | undefined;
        try {
            await store.ensure({ repoKey: 'acme/brand-new' }, 'alice');
        } catch (err) {
            caught = err as Error;
        }
        expect(caught?.message).to.equal('simulated SQLITE_BUSY');

        // Nothing partial persisted; existing row untouched.
        expect((await store.list('alice')).map(w => w.id)).to.deep.equal([existing.id]);

        // Retry after transient failure succeeds.
        shouldFail = false;
        const created = await store.ensure({ repoKey: 'acme/brand-new' }, 'alice');
        const reloaded = new SqliteTestCloudWorkspaceStore(legacyPath, sqlitePath);
        expect((await reloaded.list('alice')).map(w => w.id).sort()).to.deep.equal([existing.id, created.id].sort());
    });
});
