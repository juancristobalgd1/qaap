// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapProjectSessionSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapProjectSessionStore } from './qaap-project-session-store';

class InMemoryProjectSessionStore extends QaapProjectSessionStore {
    protected override schedulePersist(): void {
        /* no disk in unit tests */
    }
}

class SqliteTestProjectSessionStore extends QaapProjectSessionStore {
    protected override readonly storePath: string;
    protected override readonly sqlitePath: string;

    constructor(storePath: string, sqlitePath: string) {
        super();
        this.storePath = storePath;
        this.sqlitePath = sqlitePath;
    }

    initialize(): void {
        this.init();
    }

    flushNow(): void {
        this.persistNow();
    }

    sqlite(): QaapSqliteStore {
        return this.getSqliteStore();
    }

    protected override schedulePersist(): void {
        /* flush explicitly via flushNow() in deterministic unit tests */
    }
}

describe('QaapProjectSessionStore.deleteForUser', () => {

    it('removes a GitHub session whatever the case of owner/repo, and only for that user', () => {
        const store = new InMemoryProjectSessionStore();
        store.upsertForUser('alice', { repoKey: 'github:Acme/Shop' });
        store.upsertForUser('alice', { repoKey: 'github:acme/blog' });
        store.upsertForUser('bob', { repoKey: 'github:Acme/Shop' });

        expect(store.deleteForUser('alice', 'github:acme/shop')).to.equal(true);

        expect(store.listForUser('alice').map(session => session.repoKey)).to.deep.equal(['github:acme/blog']);
        expect(store.listForUser('bob').map(session => session.repoKey)).to.deep.equal(['github:Acme/Shop']);
        expect(store.deleteForUser('alice', 'github:acme/shop')).to.equal(false);
    });
});

describe('QaapProjectSessionStore removed repositories', () => {

    it('remembers a removed GitHub repository per user, whatever the case, until it is cleared', () => {
        const store = new InMemoryProjectSessionStore();
        store.markRepositoryRemoved('alice', 'github:Acme/Shop');

        expect(store.isRepositoryRemoved('alice', 'github:acme/shop')).to.equal(true);
        expect(store.isRepositoryRemoved('bob', 'github:acme/shop')).to.equal(false);
        expect(store.isRepositoryRemoved('alice', 'github:acme/blog')).to.equal(false);

        expect(store.clearRepositoryRemoved('alice', 'github:ACME/shop')).to.equal(true);
        expect(store.isRepositoryRemoved('alice', 'github:acme/shop')).to.equal(false);
    });
});

// Production (juancristobalgd1, Oct 7 2026): the removal was recorded under `github:owner/repo`, but the
// project's path-keyed sessions (`recent:file:///…`, `ws:file:///…`) survived and listed it again.
describe('QaapProjectSessionStore removed repositories and path-keyed sessions', () => {

    const login = 'juancristobalgd1';
    const clone = 'file:///workspace/repos/users/juancristobalgd1/juancristobalgd1/vyyq';

    it('treats ws:, recent:, file: and cwd keys of a removed clone as removed', () => {
        const store = new InMemoryProjectSessionStore();
        store.markRepositoryRemoved(login, 'github:juancristobalgd1/vyyq');

        expect(store.isRepositoryRemoved(login, `ws:${clone}`)).to.equal(true);
        expect(store.isRepositoryRemoved(login, `recent:${clone}`)).to.equal(true);
        expect(store.isRepositoryRemoved(login, clone)).to.equal(true);
        expect(store.isRepositoryRemoved(login, '/workspace/repos/users/juancristobalgd1/juancristobalgd1/vyyq/web')).to.equal(true);
        expect(store.isRepositoryRemoved(login, 'ws:file:///workspace/repos/users/juancristobalgd1/juancristobalgd1/other')).to.equal(false);
    });

    it('does not list path-keyed sessions of a removed repository', () => {
        const store = new InMemoryProjectSessionStore();
        store.upsertForUser(login, { repoKey: `recent:${clone}`, agentState: 'working', lastTask: 'Starting dev server…', previewUrl: 'https://preview.example/vyyq' });
        store.upsertForUser(login, { repoKey: `ws:${clone}` });
        store.upsertForUser(login, { repoKey: 'github:juancristobalgd1/other' });
        store.markRepositoryRemoved(login, 'github:juancristobalgd1/vyyq');

        expect(store.listForUser(login).map(session => session.repoKey)).to.deep.equal(['github:juancristobalgd1/other']);
    });

    it('deletes every session of the repository, whatever key the hub used', () => {
        const store = new InMemoryProjectSessionStore();
        store.upsertForUser(login, { repoKey: `recent:${clone}` });
        store.upsertForUser(login, { repoKey: `ws:${clone}` });
        store.upsertForUser(login, { repoKey: 'github:JuanCristobalGD1/vyyq' });
        store.upsertForUser(login, { repoKey: 'github:juancristobalgd1/other' });

        expect(store.deleteForUser(login, 'github:juancristobalgd1/vyyq')).to.equal(true);

        expect(store.listForUser(login).map(session => session.repoKey)).to.deep.equal(['github:juancristobalgd1/other']);
    });
});

describe('QaapProjectSessionStore SQLite dirty-key persistence', () => {

    let tmpDir: string;
    let legacyPath: string;
    let sqlitePath: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-proj-session-store-'));
        legacyPath = path.join(tmpDir, 'project-sessions.json');
        sqlitePath = path.join(tmpDir, 'project-sessions.sqlite');
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('persists upsert, update, delete, upsert-after-delete, delete-after-upsert, and lazy pruning across reload', () => {
        const store = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        store.initialize();

        store.upsertForUser('alice', { repoKey: 'github:acme/one', branch: 'main', lastTask: 'init' });
        store.upsertForUser('alice', { repoKey: 'github:acme/two', branch: 'dev' });
        store.upsertForUser('alice', { repoKey: 'github:acme/three', branch: 'feat' });
        store.upsertForUser('bob', { repoKey: 'github:acme/one', branch: 'main' });
        store.flushNow();

        // Update existing session.
        store.upsertForUser('alice', { repoKey: 'github:acme/one', branch: 'release', tokens: '1200' });
        store.flushNow();

        // Upsert-after-delete within a single flush window: row must survive with updated state.
        expect(store.deleteForUser('alice', 'github:acme/two')).to.equal(true);
        store.upsertForUser('alice', { repoKey: 'github:acme/two', branch: 'reborn', lastTask: 'restored' });

        // Delete-after-upsert within a single flush window (both newly created and pre-existing rows).
        store.upsertForUser('alice', { repoKey: 'github:acme/transient', branch: 'tmp' });
        expect(store.deleteForUser('alice', 'github:acme/transient')).to.equal(true);
        store.upsertForUser('alice', { repoKey: 'github:acme/three', branch: 'doomed' });
        expect(store.deleteForUser('alice', 'github:acme/three')).to.equal(true);
        store.flushNow();

        // Lazy pruning via listForUser after marking a repository removed persists the deletion.
        store.markRepositoryRemoved('bob', 'github:acme/one');
        expect(store.listForUser('bob')).to.deep.equal([]);
        store.flushNow();

        // Reload on a fresh store instance from SQLite.
        const reloaded = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        reloaded.initialize();

        const aliceSessions = reloaded.listForUser('alice').sort((a, b) => a.repoKey.localeCompare(b.repoKey));
        expect(aliceSessions.map(s => s.repoKey)).to.deep.equal(['github:acme/one', 'github:acme/two']);
        expect(aliceSessions[0]).to.include({ branch: 'release', tokens: '1200', lastTask: 'init' });
        expect(aliceSessions[1]).to.include({ branch: 'reborn', lastTask: 'restored' });
        expect(reloaded.listForUser('bob')).to.deep.equal([]);
    });

    it('migrates legacy JSON and flushes only subsequent dirty keys via applyBatch', () => {
        const legacyPayload = {
            users: [
                ['alice', [
                    ['github:acme/legacy-a', { repoKey: 'github:acme/legacy-a', branch: 'main', lastActiveAt: '2026-01-01T00:00:00.000Z' }],
                    ['github:acme/legacy-b', { repoKey: 'github:acme/legacy-b', branch: 'dev', lastActiveAt: '2026-01-01T00:00:00.000Z' }],
                ]],
            ],
        };
        fs.writeFileSync(legacyPath, JSON.stringify(legacyPayload), 'utf8');

        const store = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        store.initialize();

        const sqlite = store.sqlite();
        let replaceCalls = 0;
        const batchCalls: Array<{ upserts: string[]; deletes: string[] }> = [];
        const origReplace = sqlite.replace.bind(sqlite);
        const origApplyBatch = sqlite.applyBatch.bind(sqlite);

        sqlite.replace = ((entries: readonly (readonly [string, unknown])[]) => {
            replaceCalls++;
            return origReplace(entries);
        }) as typeof sqlite.replace;
        sqlite.applyBatch = ((upserts: readonly (readonly [string, unknown])[], deletes: readonly string[]) => {
            batchCalls.push({
                upserts: upserts.map(([key]) => key),
                deletes: [...deletes],
            });
            return origApplyBatch(upserts, deletes);
        }) as typeof sqlite.applyBatch;

        // Clean flush right after migration is a no-op.
        store.flushNow();
        expect(replaceCalls).to.equal(0);
        expect(batchCalls).to.have.length(0);

        // Updating one migrated session writes only that row.
        store.upsertForUser('alice', { repoKey: 'github:acme/legacy-a', branch: 'next' });
        store.flushNow();
        expect(replaceCalls).to.equal(0);
        expect(batchCalls).to.deep.equal([{ upserts: ['alice\0github:acme/legacy-a'], deletes: [] }]);

        const reloaded = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        reloaded.initialize();
        const reloadedAlice = reloaded.listForUser('alice').sort((a, b) => a.repoKey.localeCompare(b.repoKey));
        expect(reloadedAlice.map(s => [s.repoKey, s.branch])).to.deep.equal([
            ['github:acme/legacy-a', 'next'],
            ['github:acme/legacy-b', 'dev'],
        ]);
    });

    it('never calls replace() on steady-state single-row updates or deletes and batches only touched keys', () => {
        const store = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        store.initialize();

        for (let i = 0; i < 25; i++) {
            store.upsertForUser(`user-${i % 5}`, { repoKey: `github:acme/repo-${i}`, branch: 'main' });
        }
        store.flushNow();

        const sqlite = store.sqlite();
        let replaceCalls = 0;
        const batchCalls: Array<{ upserts: Array<readonly [string, QaapProjectSessionSummary]>; deletes: string[] }> = [];
        const origReplace = sqlite.replace.bind(sqlite);
        const origApplyBatch = sqlite.applyBatch.bind(sqlite);

        sqlite.replace = ((entries: readonly (readonly [string, unknown])[]) => {
            replaceCalls++;
            return origReplace(entries);
        }) as typeof sqlite.replace;
        sqlite.applyBatch = ((upserts: readonly (readonly [string, unknown])[], deletes: readonly string[]) => {
            batchCalls.push({
                upserts: upserts.map(([k, v]) => [k, v as QaapProjectSessionSummary] as const),
                deletes: [...deletes],
            });
            return origApplyBatch(upserts, deletes);
        }) as typeof sqlite.applyBatch;

        // Single-row upsert flushes exactly 1 row, 0 deletes, 0 replace().
        store.upsertForUser('user-2', { repoKey: 'github:acme/repo-7', branch: 'hotfix', lastTask: 'fixing' });
        store.flushNow();
        expect(replaceCalls).to.equal(0);
        expect(batchCalls).to.have.length(1);
        expect(batchCalls[0].upserts.map(([k]) => k)).to.deep.equal(['user-2\0github:acme/repo-7']);
        expect(batchCalls[0].deletes).to.deep.equal([]);

        // Second flush with no changes does not touch SQLite.
        store.flushNow();
        expect(batchCalls).to.have.length(1);

        // Single-row delete flushes 0 upserts, 1 delete, 0 replace().
        expect(store.deleteForUser('user-3', 'github:acme/repo-8')).to.equal(true);
        store.flushNow();
        expect(replaceCalls).to.equal(0);
        expect(batchCalls).to.have.length(2);
        expect(batchCalls[1].upserts).to.have.length(0);
        expect(batchCalls[1].deletes).to.deep.equal(['user-3\0github:acme/repo-8']);

        // Reload confirms all remaining 24 rows are intact and the updated row has new fields.
        const reloaded = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        reloaded.initialize();
        let total = 0;
        for (let u = 0; u < 5; u++) {
            total += reloaded.listForUser(`user-${u}`).length;
        }
        expect(total).to.equal(24);
        const repo7 = reloaded.listForUser('user-2').find(s => s.repoKey === 'github:acme/repo-7');
        expect(repo7).to.include({ branch: 'hotfix', lastTask: 'fixing' });
    });

    it('keeps dirtyKeys and deletedKeys intact if applyBatch throws and flushes them on retry', () => {
        const store = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        store.initialize();

        store.upsertForUser('alice', { repoKey: 'github:acme/keep', branch: 'v1' });
        store.upsertForUser('alice', { repoKey: 'github:acme/drop', branch: 'v1' });
        store.flushNow();

        const sqlite = store.sqlite();
        const origApplyBatch = sqlite.applyBatch.bind(sqlite);
        let failNext = true;
        sqlite.applyBatch = ((upserts: readonly (readonly [string, unknown])[], deletes: readonly string[]) => {
            if (failNext) {
                failNext = false;
                throw new Error('simulated SQLITE_BUSY');
            }
            return origApplyBatch(upserts, deletes);
        }) as typeof sqlite.applyBatch;

        store.upsertForUser('alice', { repoKey: 'github:acme/keep', branch: 'v2' });
        store.upsertForUser('alice', { repoKey: 'github:acme/new', branch: 'v1' });
        expect(store.deleteForUser('alice', 'github:acme/drop')).to.equal(true);

        // First flush fails (swallowed with warning), leaving dirtyKeys and deletedKeys pending.
        store.flushNow();

        // Disk still reflects pre-failure state.
        const midReload = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        midReload.initialize();
        expect(midReload.listForUser('alice').map(s => [s.repoKey, s.branch]).sort()).to.deep.equal([
            ['github:acme/drop', 'v1'],
            ['github:acme/keep', 'v1'],
        ]);

        // Retry flushes all pending upserts and deletes without losing them.
        store.flushNow();

        const finalReload = new SqliteTestProjectSessionStore(legacyPath, sqlitePath);
        finalReload.initialize();
        expect(finalReload.listForUser('alice').map(s => [s.repoKey, s.branch]).sort()).to.deep.equal([
            ['github:acme/keep', 'v2'],
            ['github:acme/new', 'v1'],
        ]);
    });
});
