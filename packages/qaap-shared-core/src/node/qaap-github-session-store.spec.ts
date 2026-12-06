// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapGithubSessionStore } from './qaap-github-session-store';

/** Simulates one backend process (main or tenant) loading the shared store. */
class TestGithubSessionStore extends QaapGithubSessionStore {
    sessionReads = 0;

    start(): this {
        this.init();
        return this;
    }

    /** Simulates the positive/negative sync TTL elapsing. */
    expireSyncCaches(): void {
        this.sessionCheckedAt.clear();
        this.missingSessions.clear();
        this.sessionsListSyncedAt = 0;
    }

    /** Many simulated processes live in one test process: skip the process-level signal hooks. */
    protected override installShutdownHandlers(): void { }

    protected override readPersistedSession(key: string): ReturnType<QaapGithubSessionStore['readPersistedSession']> {
        this.sessionReads++;
        return super.readPersistedSession(key);
    }
}

const alice = { accessToken: 't', user: { provider: 'github' as const, login: 'alice', name: 'Alice' } };

describe('QaapGithubSessionStore (shared SQLite file across backends)', () => {
    let dir: string;
    let previousStorePath: string | undefined;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-auth-store-'));
        previousStorePath = process.env.QAAP_AUTH_STORE_PATH;
        process.env.QAAP_AUTH_STORE_PATH = path.join(dir, 'sessions.json');
    });

    afterEach(() => {
        if (previousStorePath === undefined) {
            delete process.env.QAAP_AUTH_STORE_PATH;
        } else {
            process.env.QAAP_AUTH_STORE_PATH = previousStorePath;
        }
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('consumes an OAuth state created by another process sharing the store', () => {
        const processA = new TestGithubSessionStore().start();
        const processB = new TestGithubSessionStore().start();
        const state = processA.createOAuthState();
        expect(processB.consumeOAuthState(state)).to.equal(true);
        // Single use, also across processes.
        expect(processA.consumeOAuthState(state)).to.equal(false);
        expect(processB.consumeOAuthState(state)).to.equal(false);
    });

    it('persists the GitHub account id of a new session across processes', () => {
        const processA = new TestGithubSessionStore().start();
        const id = processA.createSession({ accessToken: 't', user: { ...alice.user, githubId: 77 } });
        processA.flushPendingPersist();
        expect(new TestGithubSessionStore().start().getSession(id)?.user.githubId).to.equal(77);
    });

    it('never stores an invalid GitHub account id', () => {
        const store = new TestGithubSessionStore().start();
        const id = store.createSession({ accessToken: 't', user: { ...alice.user, githubId: -5 } });
        expect(store.getSession(id)?.user.githubId).to.equal(undefined);
    });

    it('backfills an old session once and persists it, without ever rebinding it', () => {
        const processA = new TestGithubSessionStore().start();
        const id = processA.createSession(alice);
        processA.flushPendingPersist();
        expect(processA.setSessionGithubId(id, 0)).to.equal(false);
        expect(processA.setSessionGithubId('unknown', 5)).to.equal(false);
        expect(processA.setSessionGithubId(id, 99)).to.equal(true);
        processA.flushPendingPersist();
        expect(new TestGithubSessionStore().start().getSession(id)?.user.githubId).to.equal(99);
        expect(processA.setSessionGithubId(id, 100)).to.equal(false);
        expect(processA.getSession(id)?.user.githubId).to.equal(99);
    });

    it('rejects unknown and missing states', () => {
        const store = new TestGithubSessionStore().start();
        expect(store.consumeOAuthState(undefined)).to.equal(false);
        expect(store.consumeOAuthState('not-a-state')).to.equal(false);
    });

    it('does not wipe keys written by another process when flushing', () => {
        const processA = new TestGithubSessionStore().start();
        const processB = new TestGithubSessionStore().start();
        const state = processA.createOAuthState();
        processB.createSession({ accessToken: 't', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        processB.flushPendingPersist();
        const processC = new TestGithubSessionStore().start();
        expect(processC.listSessions().map(session => session.user.login)).to.deep.equal(['alice']);
        expect(processC.consumeOAuthState(state)).to.equal(true);
    });

    it('persists session deletion per key', () => {
        const store = new TestGithubSessionStore().start();
        const id = store.createSession({ accessToken: 't', user: { provider: 'github', login: 'bob', name: 'Bob' } });
        store.flushPendingPersist();
        store.deleteSession(id);
        store.flushPendingPersist();
        expect(new TestGithubSessionStore().start().getSession(id)).to.equal(undefined);
    });

    it('finds a session created by another process after this one started', () => {
        const processA = new TestGithubSessionStore().start();
        const processB = new TestGithubSessionStore().start();
        const id = processB.createSession(alice);
        processB.flushPendingPersist();
        expect(processA.getSession(id)?.user.login).to.equal('alice');
        // Cached afterwards: no extra SQLite read within the TTL.
        const reads = processA.sessionReads;
        expect(processA.getSession(id)?.user.login).to.equal('alice');
        expect(processA.sessionReads).to.equal(reads);
    });

    it('caches known-missing session ids briefly', () => {
        const store = new TestGithubSessionStore().start();
        expect(store.getSession('missing-id')).to.equal(undefined);
        expect(store.getSession('missing-id')).to.equal(undefined);
        expect(store.sessionReads).to.equal(1);
        store.expireSyncCaches();
        expect(store.getSession('missing-id')).to.equal(undefined);
        expect(store.sessionReads).to.equal(2);
    });

    it('propagates a logout from another process', () => {
        const processA = new TestGithubSessionStore().start();
        const id = processA.createSession(alice);
        processA.flushPendingPersist();
        const processB = new TestGithubSessionStore().start();
        expect(processB.getSession(id)?.user.login).to.equal('alice');
        // Process C never cached the session, but its logout must still reach SQLite.
        const processC = new TestGithubSessionStore();
        processC.start().deleteSession(id);
        processA.expireSyncCaches();
        processB.expireSyncCaches();
        expect(processA.getSession(id)).to.equal(undefined);
        expect(processB.getSession(id)).to.equal(undefined);
        expect(processB.listSessions()).to.deep.equal([]);
    });

    it('lists sessions created by another process once the sync TTL elapses', () => {
        const processA = new TestGithubSessionStore().start();
        const processB = new TestGithubSessionStore().start();
        processB.createSession(alice);
        processB.flushPendingPersist();
        processA.expireSyncCaches();
        expect(processA.listSessions().map(session => session.user.login)).to.deep.equal(['alice']);
    });

    it('lists the sessions of a login newest first, one per token, for request-less work', async () => {
        const processA = new TestGithubSessionStore().start();
        processA.createSession({ accessToken: 'old', user: { provider: 'github', login: 'Alice', name: 'Alice' } });
        processA.createSession({ accessToken: 'other-user', user: { provider: 'github', login: 'bob', name: 'Bob' } });
        processA.flushPendingPersist();
        await new Promise(resolve => setTimeout(resolve, 5));
        processA.createSession({ accessToken: 'new', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        processA.createSession({ accessToken: 'new', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        processA.flushPendingPersist();
        const processB = new TestGithubSessionStore().start();
        expect(processB.listSessionsForLogin('ALICE').map(session => session.accessToken)).to.deep.equal(['new', 'old']);
        expect(processB.findAccessTokenForLogin('alice')).to.equal('new');
        expect(processB.listSessionsForLogin('carol')).to.deep.equal([]);
        expect(processB.listSessionsForLogin(undefined)).to.deep.equal([]);
    });

    it('moves a token GitHub refused behind the user\'s other sessions', () => {
        const store = new TestGithubSessionStore().start();
        store.createSession({ accessToken: 'older', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        store.flushPendingPersist();
        store.createSession({ accessToken: 'newest-revoked', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        expect(store.findAccessTokenForLogin('alice')).to.equal('newest-revoked');
        store.markTokenRejected('newest-revoked');
        expect(store.listSessionsForLogin('alice').map(session => session.accessToken)).to.deep.equal(['older', 'newest-revoked']);
        expect(store.findAccessTokenForLogin('alice')).to.equal('older');
    });

    it('puts a session not yet persisted first', () => {
        const store = new TestGithubSessionStore().start();
        store.createSession({ accessToken: 'stored', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        store.flushPendingPersist();
        store.createSession({ accessToken: 'unflushed', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        expect(store.listSessionsForLogin('alice').map(session => session.accessToken)).to.deep.equal(['unflushed', 'stored']);
    });

    it('keeps an unflushed local session visible', () => {
        const store = new TestGithubSessionStore().start();
        const id = store.createSession(alice);
        store.expireSyncCaches();
        expect(store.getSession(id)?.user.login).to.equal('alice');
        expect(store.listSessions()).to.have.length(1);
    });
});
