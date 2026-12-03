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

/** One simulated backend process sharing the SQLite file. */
class GithubIdProbe extends QaapGithubSessionStore {
    start(): this {
        this.init();
        return this;
    }

    rawValue(key: string): unknown {
        return this.getSqliteStore().get<unknown>(key);
    }

    /** Writes a row as another process would, bypassing this instance's cache. */
    writeRawRow(key: string, value: unknown): void {
        this.getSqliteStore().set(key, value);
    }

    protected override installShutdownHandlers(): void { }
}

const alice = { provider: 'github' as const, login: 'alice', name: 'Alice' };

describe('QaapGithubSessionStore.setSessionGithubId across processes', () => {
    let dir: string;
    let previousStorePath: string | undefined;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-auth-gid-'));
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

    it('does not resurrect a session another process signed out while the lookup was running', () => {
        const processA = new GithubIdProbe().start();
        const id = processA.createSession({ accessToken: 'gho_secret', user: alice });
        processA.flushPendingPersist();
        const processB = new GithubIdProbe().start();
        // A starts the backfill with its (fresh, cached) copy; B signs the user out during GET /user.
        expect(processA.getSession(id)?.user.login).to.equal('alice');
        processB.deleteSession(id);

        expect(processA.setSessionGithubId(id, 321)).to.equal(false);
        processA.flushPendingPersist();

        expect(processA.rawValue(`session:${id}`)).to.equal(undefined);
        expect(processA.getSession(id)).to.equal(undefined);
        expect(processB.getSession(id)).to.equal(undefined);
        expect(new GithubIdProbe().start().getSession(id)).to.equal(undefined);
    });

    it('writes only the id, keeping what another process changed in the stored session', () => {
        const processA = new GithubIdProbe().start();
        const id = processA.createSession({ accessToken: 'gho_old', user: alice });
        processA.flushPendingPersist();
        expect(processA.getSession(id)?.accessToken).to.equal('gho_old');
        // Another process re-signed the same session id with a new token and a new display name.
        const processB = new GithubIdProbe().start();
        processB.writeRawRow(`session:${id}`, { accessToken: 'gho_new', user: { ...alice, name: 'Alice B' } });

        expect(processA.setSessionGithubId(id, 321)).to.equal(true);

        const stored = new GithubIdProbe().start().getSession(id);
        expect(stored?.accessToken).to.equal('gho_new');
        expect(stored?.user).to.deep.equal({ ...alice, name: 'Alice B', githubId: 321 });
        expect(processA.getSession(id)?.accessToken).to.equal('gho_new');
        expect(processA.getSession(id)?.user.githubId).to.equal(321);
    });

    it('does not replace an id another process already stored', () => {
        const processA = new GithubIdProbe().start();
        const id = processA.createSession({ accessToken: 't', user: alice });
        processA.flushPendingPersist();
        const processB = new GithubIdProbe().start();
        expect(processB.setSessionGithubId(id, 7)).to.equal(true);
        expect(processA.setSessionGithubId(id, 8)).to.equal(false);
        expect(new GithubIdProbe().start().getSession(id)?.user.githubId).to.equal(7);
    });

    it('stores the id of a session whose first write is still pending', () => {
        const store = new GithubIdProbe().start();
        const id = store.createSession({ accessToken: 't', user: alice });
        expect(store.setSessionGithubId(id, 5)).to.equal(true);
        store.flushPendingPersist();
        expect(new GithubIdProbe().start().getSession(id)?.user.githubId).to.equal(5);
    });
});
