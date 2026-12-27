/********************************************************************************
 * Copyright (C) 2026 and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 *
 * SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
 ********************************************************************************/

import { expect } from 'chai';
import {
    fetchAccessibleGithubRepository,
    fetchGithubRepositories,
    fetchGithubRepositoryRequest,
    listGithubRepositories,
} from './qaap-github-api';
import { GITHUB_REPOSITORY_LIST_TTL_MS, githubRepositoryListCache } from './qaap-github-repository-list-cache';

/** One repository as the fake GitHub knows it for the caller. */
interface FakeRepo {
    fullName: string;
    /** Part of `GET /user/repos`: owner, collaborator or organization member. */
    listed: boolean;
    private?: boolean;
    visibility?: 'public' | 'private' | 'internal';
    permission?: 'admin' | 'maintain' | 'push' | 'triage' | 'pull';
    /** Status `GET /repos` answers instead of the repository. */
    getStatus?: number;
}

const CASES: { title: string; repo?: FakeRepo; ask?: string; requests: number }[] = [
    { title: 'own private', repo: { fullName: 'me/a', listed: true, private: true, permission: 'admin' }, requests: 1 },
    { title: 'own public', repo: { fullName: 'me/a', listed: true, permission: 'admin' }, requests: 1 },
    { title: 'other case', repo: { fullName: 'Me/Alpha', listed: true, permission: 'admin' }, ask: 'mE/ALPHA', requests: 1 },
    { title: 'private collaborator, read only', repo: { fullName: 'you/a', listed: true, private: true, permission: 'pull' }, requests: 1 },
    { title: 'public collaborator, push', repo: { fullName: 'you/a', listed: true, permission: 'push' }, requests: 1 },
    { title: 'public triage', repo: { fullName: 'org/a', listed: true, permission: 'triage' }, requests: 1 },
    { title: 'public maintain', repo: { fullName: 'org/a', listed: true, permission: 'maintain' }, requests: 1 },
    { title: 'public organization member, read only', repo: { fullName: 'org/a', listed: true, permission: 'pull' }, requests: 2 },
    { title: 'unrelated public', repo: { fullName: 'stranger/a', listed: false, permission: 'pull' }, requests: 2 },
    { title: 'unrelated public without permissions', repo: { fullName: 'stranger/a', listed: false }, requests: 2 },
    { title: 'enterprise internal, not a member', repo: { fullName: 'corp/a', listed: false, private: true, visibility: 'internal', permission: 'pull' }, requests: 2 },
    { title: 'missing or private to others', ask: 'stranger/secret', requests: 1 },
    { title: 'renamed: old name redirects', repo: { fullName: 'me/new-name', listed: true, private: true, permission: 'admin' }, ask: 'me/old-name', requests: 1 },
    { title: 'SAML enforced, left out of the listing', repo: { fullName: 'saml/a', listed: false, getStatus: 403 }, requests: 2 },
    { title: 'unavailable for legal reasons', repo: { fullName: 'me/a', listed: true, getStatus: 451 }, requests: 2 },
    { title: 'path traversal', ask: '../user', requests: 0 },
];

describe('GitHub repository listing and access', () => {
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    let requests: string[];

    const json = (repo: FakeRepo, id = 1) => {
        const [owner, name] = repo.fullName.split('/');
        const level = ['pull', 'triage', 'push', 'maintain', 'admin'].indexOf(repo.permission ?? '');
        return {
            id, full_name: repo.fullName, name, owner: { login: owner }, clone_url: 'c', html_url: 'h', default_branch: 'main',
            private: !!repo.private, visibility: repo.visibility ?? (repo.private ? 'private' : 'public'), updated_at: '',
            permissions: repo.permission && { pull: level >= 0, triage: level >= 1, push: level >= 2, maintain: level >= 3, admin: level >= 4 },
        };
    };

    /** `GET /user/repos` and `GET /repos/:owner/:repo` over `repos`; `GET /repos` also answers for redirects. */
    function fakeGithub(repos: FakeRepo[], options: { link?: boolean; fail?: (path: string) => number | undefined } = {}): void {
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            requests.push(url.pathname + url.search);
            const failure = options.fail?.(url.pathname + url.search);
            if (failure) {
                return new Response('{}', { status: failure, headers: failure === 429 ? { 'retry-after': '60' } : {} });
            }
            if (url.pathname === '/user/repos') {
                const page = Number(url.searchParams.get('page'));
                const listed = repos.filter(repo => repo.listed);
                const last = Math.max(1, Math.ceil(listed.length / 100));
                const rel = (n: number, name: string) => `<https://api.github.com/user/repos?per_page=100&page=${n}>; rel="${name}"`;
                const headers: Record<string, string> = options.link === false || last === 1 ? {}
                    : { link: page < last ? `${rel(page + 1, 'next')}, ${rel(last, 'last')}` : `${rel(1, 'first')}, ${rel(page - 1, 'prev')}` };
                return new Response(JSON.stringify(listed.slice((page - 1) * 100, page * 100).map(json)), { headers });
            }
            const asked = decodeURIComponent(url.pathname.slice('/repos/'.length)).toLowerCase();
            const found = repos.find(repo => repo.fullName.toLowerCase() === asked)
                ?? (asked === 'me/old-name' ? repos.find(repo => repo.fullName === 'me/new-name') : undefined);
            return !found ? new Response('{}', { status: 404 })
                : found.getStatus ? new Response('{}', { status: found.getStatus })
                    : new Response(JSON.stringify(json(found)));
        }) as typeof fetch;
    }

    /** The access check this replaces: download the whole listing and look the name up. */
    async function oracle(owner: string, name: string): Promise<string | undefined> {
        return (await fetchGithubRepositories('token')).find(repo =>
            repo.owner.toLowerCase() === owner.toLowerCase() && repo.name.toLowerCase() === name.toLowerCase())?.fullName;
    }

    beforeEach(() => {
        requests = [];
        githubRepositoryListCache.clear();
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        Date.now = realNow;
        githubRepositoryListCache.clear();
    });

    for (const testCase of CASES) {
        it(`allows exactly what the listing allows: ${testCase.title}`, async () => {
            fakeGithub(testCase.repo ? [testCase.repo] : []);
            const [owner, name] = (testCase.ask ?? testCase.repo!.fullName).split('/');
            const expected = await oracle(owner, name);
            requests = [];
            expect((await fetchAccessibleGithubRepository('token', owner, name))?.fullName).to.equal(expected);
            expect(requests).to.have.length(testCase.requests);
        });
    }

    it('never allows more than the listing over random relations', async () => {
        let seed = 7;
        const random = <T>(values: T[]): T => values[(seed = (seed * 48271) % 2147483647) % values.length];
        for (let i = 0; i < 300; i++) {
            const listed = random([true, false]);
            const isPrivate = random([true, false]);
            // What GitHub can report: without a relation, only read, and only on public or internal repositories.
            const repo: FakeRepo = {
                fullName: 'o/r', listed,
                private: isPrivate,
                visibility: isPrivate ? (listed ? random(['private', 'internal'] as const) : 'internal') : 'public',
                permission: listed ? random(['admin', 'maintain', 'push', 'triage', 'pull'] as const) : 'pull',
            };
            githubRepositoryListCache.clear();
            fakeGithub([repo]);
            expect((await fetchAccessibleGithubRepository('token', 'o', 'r'))?.fullName, JSON.stringify(repo)).to.equal(await oracle('o', 'r'));
        }
    });

    it('does not take a rate limit, an outage or an expired token for "not found"', async () => {
        for (const status of [401, 429, 500]) {
            requests = [];
            fakeGithub([], { fail: () => status });
            const error = await fetchAccessibleGithubRepository('token', 'o', 'r').then(() => undefined, err => err);
            expect(error?.status).to.equal(status);
            expect(requests).to.have.length(1);
        }
    });

    const account = (size: number): FakeRepo[] => Array.from({ length: size }, (_, i) => ({ fullName: `me/r${i}`, listed: true }));

    for (const size of [0, 1, 99, 100, 101, 300, 1000]) {
        it(`reads ${size} repositories in order with no empty page`, async () => {
            fakeGithub(account(size));
            expect((await fetchGithubRepositories('token')).map(repo => repo.name)).to.deep.equal(account(size).map((_, i) => `r${i}`));
            // Exactly one full page comes without a `Link` header, as from GitHub, so one more page is asked for, as before.
            expect(requests).to.have.length(size === 100 ? 2 : Math.max(1, Math.ceil(size / 100)));
        });
        it(`reads ${size} repositories page by page without a Link header`, async () => {
            fakeGithub(account(size), { link: false });
            expect(await fetchGithubRepositories('token')).to.have.length(size);
            expect(requests).to.have.length(Math.floor(size / 100) + 1);
        });
    }

    it('asks for the remaining pages at most three at a time and stops after a failure', async () => {
        let inFlight = 0;
        let peak = 0;
        fakeGithub(account(1000), { fail: path => path.includes('&page=3&') ? 502 : undefined });
        const fake = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            peak = Math.max(peak, ++inFlight);
            await new Promise(resolve => setTimeout(resolve, 2));
            inFlight--;
            return fake(input, init);
        }) as typeof fetch;
        const error = await fetchGithubRepositories('token').then(() => undefined, err => err);
        expect(error?.status).to.equal(502);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(peak).to.equal(3);
        expect(requests.length).to.be.at.most(5);
    });

    it('shares one listing between concurrent and repeated callers until it expires', async () => {
        fakeGithub(account(3));
        const [first, second] = await Promise.all([listGithubRepositories('token'), listGithubRepositories('token')]);
        first.pop();
        expect(second).to.have.length(3);
        expect(await listGithubRepositories('token')).to.have.length(3);
        expect(requests).to.have.length(1);
        const later = realNow() + GITHUB_REPOSITORY_LIST_TTL_MS + 1;
        Date.now = () => later;
        await listGithubRepositories('token');
        expect(requests).to.have.length(2);
    });

    it('never answers one token with the listing of another', async () => {
        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const token = (init?.headers as Record<string, string>).Authorization.slice('Bearer '.length);
            requests.push(token);
            return new Response(JSON.stringify([json({ fullName: `${token}/own`, listed: true })]));
        }) as typeof fetch;
        const both = await Promise.all([listGithubRepositories('alice'), listGithubRepositories('bob')]);
        expect(both.map(list => list[0].fullName)).to.deep.equal(['alice/own', 'bob/own']);
        expect((await listGithubRepositories('alice'))[0].fullName).to.equal('alice/own');
        expect(requests).to.deep.equal(['alice', 'bob']);
    });

    it('keeps no failure, and drops the listing when GitHub refuses or misses something', async () => {
        let status: number | undefined = 500;
        fakeGithub(account(1), { fail: () => status });
        await listGithubRepositories('token').then(() => expect.fail(), () => undefined);
        status = undefined;
        await listGithubRepositories('token');
        expect(requests).to.have.length(2);
        for (const refused of [401, 403, 404]) {
            status = refused;
            await fetchGithubRepositoryRequest('https://api.github.com/repos/o/r', { headers: { Authorization: 'Bearer token' } });
            status = undefined;
            requests = [];
            await listGithubRepositories('token');
            expect(requests, String(refused)).to.have.length(1);
        }
    });

    it('does not keep a listing that was dropped while it was being read', async () => {
        fakeGithub(account(1));
        const pending = listGithubRepositories('token');
        githubRepositoryListCache.clear();
        await pending;
        await listGithubRepositories('token');
        expect(requests).to.have.length(2);
    });
});
