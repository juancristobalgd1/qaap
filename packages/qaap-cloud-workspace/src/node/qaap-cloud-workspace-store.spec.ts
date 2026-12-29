// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapCloudWorkspaceStore } from './qaap-cloud-workspace-store';

describe('QaapCloudWorkspaceStore incremental persistence and caching', () => {
    let tmpDir: string;
    let dbPath: string;
    let legacyPath: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cw-store-'));
        dbPath = path.join(tmpDir, 'qaap-state.sqlite');
        legacyPath = path.join(tmpDir, 'cloud-workspaces.json');
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function makeStore(): { store: QaapCloudWorkspaceStore; counts: { list: number; set: number; replace: number; migrate: number } } {
        const counts = { list: 0, set: 0, replace: 0, migrate: 0 };
        const backing = new QaapSqliteStore({ databasePath: dbPath, namespace: 'cloud-workspaces', legacyPath });
        const origList = backing.list.bind(backing);
        const origSet = backing.set.bind(backing);
        const origReplace = backing.replace.bind(backing);
        const origMigrate = backing.migrateLegacy.bind(backing);
        backing.list = (() => { counts.list++; return origList(); }) as typeof backing.list;
        backing.set = ((key: string, value: unknown) => { counts.set++; return origSet(key, value); }) as typeof backing.set;
        backing.replace = ((entries: ReadonlyArray<readonly [string, unknown]>) => { counts.replace++; return origReplace(entries); }) as typeof backing.replace;
        backing.migrateLegacy = ((parse: (raw: string) => ReadonlyArray<readonly [string, unknown]>) => { counts.migrate++; return origMigrate(parse); }) as typeof backing.migrateLegacy;

        class TestCloudWorkspaceStore extends QaapCloudWorkspaceStore {
            protected override getSqliteStore(): QaapSqliteStore {
                return backing;
            }
        }
        return { store: new TestCloudWorkspaceStore(), counts };
    }

    it('updates single rows via set() without replace() and caches list() reads within TTL', async () => {
        const { store, counts } = makeStore();
        const a = await store.ensure({ repoKey: 'github:alice/app', workspaceUri: 'file:///a' }, 'alice');
        const b = await store.ensure({ repoKey: 'github:bob/api', workspaceUri: 'file:///b' }, 'bob');
        expect(await store.updatePreviewPort('github:alice/app', 4173, 'alice')).to.equal(true);
        expect(await store.updatePreviewPort('github:alice/missing', 4173, 'alice')).to.equal(false);

        const aliceRows = await store.list('alice');
        expect(aliceRows).to.have.lengthOf(1);
        expect(aliceRows[0].id).to.equal(a.id);
        expect(aliceRows[0].previewPort).to.equal(4173);

        // Mutating returned object does not mutate cache.
        (aliceRows[0] as { previewPort?: number }).previewPort = 9999;
        expect((await store.list('alice'))[0].previewPort).to.equal(4173);

        const bobRows = await store.list('bob');
        expect(bobRows.map(r => r.id)).to.deep.equal([b.id]);

        expect(counts.migrate).to.equal(1);
        expect(counts.list).to.equal(1);
        expect(counts.replace).to.equal(0);
        expect(counts.set).to.equal(3);

        // Fresh store reads persisted rows from SQLite.
        const peer = makeStore().store;
        expect((await peer.list('alice'))[0].previewPort).to.equal(4173);
        expect((await peer.list('bob'))[0].id).to.equal(b.id);
    });
});
