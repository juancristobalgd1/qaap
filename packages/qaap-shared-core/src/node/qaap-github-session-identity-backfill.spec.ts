// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapGithubSessionIdentityBackfill } from './qaap-github-session-identity-backfill';
import type { QaapGithubSessionStore, QaapGithubStoredSession } from './qaap-github-session-store';

class TestBackfill extends QaapGithubSessionIdentityBackfill {
    lookups: string[] = [];
    answer: QaapAuthSessionUser | Error = { provider: 'github', login: 'alice', name: 'Alice', githubId: 321 };
    stored = new Map<string, number>();

    constructor() {
        super();
        (this as unknown as { sessions: Partial<QaapGithubSessionStore> }).sessions = {
            setSessionGithubId: (id: string, githubId: number): boolean => {
                this.stored.set(id, githubId);
                return true;
            },
        };
    }

    protected override fetchUser(accessToken: string): Promise<QaapAuthSessionUser> {
        this.lookups.push(accessToken);
        return this.answer instanceof Error ? Promise.reject(this.answer) : Promise.resolve(this.answer);
    }
}

const old: QaapGithubStoredSession = { accessToken: 'tok', user: { provider: 'github', login: 'alice', name: 'Alice' } };

describe('QaapGithubSessionIdentityBackfill', () => {
    it('stores the id of a session that has none', async () => {
        const backfill = new TestBackfill();
        backfill.schedule('s1', old);
        await backfill.idle();
        expect(backfill.lookups).to.deep.equal(['tok']);
        expect(backfill.stored.get('s1')).to.equal(321);
    });

    it('skips sessions that already have an id, other providers and sessions without a token', async () => {
        const backfill = new TestBackfill();
        backfill.schedule('a', { ...old, user: { ...old.user, githubId: 5 } });
        backfill.schedule('b', { ...old, user: { ...old.user, provider: 'gitlab' } });
        backfill.schedule('c', { ...old, accessToken: '' });
        await backfill.idle();
        expect(backfill.lookups).to.deep.equal([]);
    });

    it('never throws and waits before retrying a failed lookup', async () => {
        const backfill = new TestBackfill();
        backfill.answer = new Error('GitHub down');
        backfill.schedule('s1', old, 1_000);
        await backfill.idle();
        expect(backfill.stored.size).to.equal(0);
        backfill.schedule('s1', old, 2_000);
        await backfill.idle();
        expect(backfill.lookups).to.have.length(1);
        backfill.answer = { provider: 'github', login: 'alice', name: 'Alice', githubId: 9 };
        backfill.schedule('s1', old, 1_000 + 10 * 60 * 1000 + 1);
        await backfill.idle();
        expect(backfill.stored.get('s1')).to.equal(9);
    });

    it('does not store the id when the token answers as another login, and backs off like any attempt', async () => {
        const backfill = new TestBackfill();
        const warnings: string[] = [];
        const warn = console.warn;
        console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
        try {
            backfill.answer = { provider: 'github', login: 'mallory', name: 'Mallory', githubId: 666 };
            const secret = { ...old, accessToken: 'gho_secret' };
            backfill.schedule('s1', secret, 1_000);
            await backfill.idle();
            expect(backfill.stored.size).to.equal(0);
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.contain('s1');
            expect(warnings[0]).not.to.contain('gho_secret');
            expect(warnings[0]).not.to.contain('mallory');
            expect(warnings[0]).not.to.contain('alice');
            backfill.schedule('s1', secret, 2_000);
            await backfill.idle();
            expect(backfill.lookups).to.have.length(1);
        } finally {
            console.warn = warn;
        }
    });

    it('accepts a login that differs only in case', async () => {
        const backfill = new TestBackfill();
        backfill.answer = { provider: 'github', login: 'Alice', name: 'Alice', githubId: 321 };
        backfill.schedule('s1', old);
        await backfill.idle();
        expect(backfill.stored.get('s1')).to.equal(321);
    });

    it('does not store an invalid id from the lookup', async () => {
        const backfill = new TestBackfill();
        backfill.answer = { provider: 'github', login: 'alice', name: 'Alice' };
        backfill.schedule('s1', old);
        await backfill.idle();
        expect(backfill.stored.size).to.equal(0);
    });

    it('runs a single lookup per session at a time and bounds the concurrency', async () => {
        const backfill = new TestBackfill();
        backfill.schedule('s1', old);
        backfill.schedule('s1', old);
        for (let i = 0; i < 10; i++) {
            backfill.schedule(`x${i}`, old);
        }
        expect(backfill.lookups).to.have.length(4);
        await backfill.idle();
    });
});
