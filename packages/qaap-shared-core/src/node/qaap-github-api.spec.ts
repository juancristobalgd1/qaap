// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { QaapGithubRepositorySummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import type { QaapGithubOAuthConfig } from './qaap-github-oauth-config';
import {
    fetchGithubActionsJobLogTail,
    githubActionsRunAndJobIds,
    rerunGithubWorkflowRunFailedJobs,
    fetchGithubCollaboratorPermission,
    fetchGithubPullRequestComments,
    fetchGithubPullRequestReviewRecords,
    parseGithubLastPage,
    fetchGithubIssueDetail,
    fetchGithubPullRequestChecks,
    fetchGithubPullRequestDetail,
    githubPullRequestTestsFromChecks,
    fetchGithubUser,
    fetchGithubPullRequestReviews,
    fetchGithubPullRequestDiff,
    fetchGithubPullRequestTimeline,
    GithubApiError,
    exchangeGithubCode,
    fetchGithubPullRequests,
    mergeGithubPullRequest,
    pickGithubPullRequestNumberForBranch,
    pickGithubOpenPullRequestNumber,
    fetchGithubRepositoryRequest,
    resolveGithubApiBaseUrl,
    resolveGithubApiTimeoutMs,
    searchGithubIssues,
    searchGithubPullRequests,
    fetchGithubRepositoryPullRequestRefs,
} from './qaap-github-api';

describe('resolveGithubApiBaseUrl', () => {
    const stub = 'http://127.0.0.1:4567/';
    const local = { QAAP_SKIP_AUTH: 'true', QAAP_CLOUD_MODE: 'local', QAAP_GITHUB_API_BASE_URL: stub };

    it('honours the override only in the local skip-auth e2e mode', () => {
        expect(resolveGithubApiBaseUrl(local)).to.equal('http://127.0.0.1:4567');
        expect(resolveGithubApiBaseUrl({ ...local, QAAP_SKIP_AUTH: '1' })).to.equal('http://127.0.0.1:4567');
    });

    it('ignores the override everywhere else', () => {
        expect(resolveGithubApiBaseUrl({})).to.equal('https://api.github.com');
        expect(resolveGithubApiBaseUrl({ QAAP_GITHUB_API_BASE_URL: stub })).to.equal('https://api.github.com');
        expect(resolveGithubApiBaseUrl({ ...local, QAAP_SKIP_AUTH: undefined })).to.equal('https://api.github.com');
        expect(resolveGithubApiBaseUrl({ ...local, QAAP_CLOUD_MODE: 'docker' })).to.equal('https://api.github.com');
        expect(resolveGithubApiBaseUrl({ ...local, NODE_ENV: 'production' })).to.equal('https://api.github.com');
        expect(resolveGithubApiBaseUrl({ ...local, QAAP_GITHUB_API_BASE_URL: 'ftp://stub' })).to.equal('https://api.github.com');
    });
});

describe('fetchGithubRepositoryRequest', () => {
    let server: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        server = http.createServer((req, res) => {
            if (req.url === '/stall-body') {
                // Headers arrive promptly, then the body never finishes.
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.write('[{"id":');
                return;
            }
            if (req.url === '/no-content') {
                res.writeHead(204).end();
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Not Found' }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('bounds the body read, not only the wait for headers', async () => {
        let error: unknown;
        try {
            await fetchGithubRepositoryRequest(`${baseUrl}/stall-body`, {}, 150);
        } catch (err) {
            error = err;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.contain('timed out');
    });

    it('returns a readable response with the upstream status', async () => {
        const response = await fetchGithubRepositoryRequest(`${baseUrl}/missing`, {}, 2_000);
        expect(response.ok).to.equal(false);
        expect(response.status).to.equal(404);
        expect(await response.json()).to.deep.equal({ message: 'Not Found' });
    });

    it('handles bodiless statuses', async () => {
        const response = await fetchGithubRepositoryRequest(`${baseUrl}/no-content`, {}, 2_000);
        expect(response.status).to.equal(204);
    });
});

describe('GitHub API wrappers with a stubbed fetch', () => {
    const originalFetch = globalThis.fetch;
    let handler: (url: string, init?: RequestInit) => Promise<Response>;

    beforeEach(() => {
        globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('lists one repository\'s pull requests, any state and newest first, with merged ones told apart', async () => {
        let requested = '';
        handler = async url => {
            requested = url;
            return new Response(JSON.stringify([
                { number: 687, title: 'Open one', state: 'open', merged_at: null },
                { number: 683, title: 'Merged one', state: 'closed', merged_at: '2026-12-06T22:00:00Z' },
                { number: 679, title: 'Closed one', state: 'closed', merged_at: null },
            ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
        const refs = await fetchGithubRepositoryPullRequestRefs('token', 'juancristobalgd1', 'qaap');
        expect(refs).to.deep.equal([
            { number: 687, title: 'Open one', state: 'open' },
            { number: 683, title: 'Merged one', state: 'merged' },
            { number: 679, title: 'Closed one', state: 'closed' },
        ]);
        const url = new URL(requested);
        expect(url.pathname).to.equal('/repos/juancristobalgd1/qaap/pulls');
        expect(Object.fromEntries(url.searchParams)).to.deep.equal({ state: 'all', sort: 'updated', direction: 'desc', per_page: '30' });
    });

    function repository(index: number): QaapGithubRepositorySummary {
        return {
            id: index,
            fullName: `octocat/repo-${index}`,
            owner: 'octocat',
            name: `repo-${index}`,
            cloneUrl: `https://github.com/octocat/repo-${index}.git`,
            htmlUrl: `https://github.com/octocat/repo-${index}`,
            defaultBranch: 'main',
            private: false,
            updatedAt: '2026-01-01T00:00:00Z',
        };
    }

    function pull(number: number): Record<string, unknown> {
        return {
            number, title: `PR ${number}`, body: undefined, head: { ref: 'feature' }, base: { ref: 'main' },
            user: { login: 'octocat' }, changed_files: 1, additions: 1, deletions: 0, state: 'open',
            html_url: `https://github.com/pr/${number}`, updated_at: '2026-01-01T00:00:00Z',
        };
    }

    function json(value: unknown, status = 200): Response {
        return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    }

    describe('fetchGithubUser', () => {
        const answer = (id: unknown): void => {
            handler = async () => json({ id, login: 'octocat', name: 'Octo', avatar_url: 'https://a/x.png' });
        };

        it('keeps the numeric account id as githubId', async () => {
            answer(583231);
            const user = await fetchGithubUser('tok');
            expect(user).to.deep.equal({ provider: 'github', login: 'octocat', name: 'Octo', avatarUrl: 'https://a/x.png', githubId: 583231 });
        });

        it('rejects ids that are not positive safe integers', async () => {
            for (const bad of [0, -1, 1.5, '583231', null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
                answer(bad);
                const user = await fetchGithubUser('tok');
                expect(user.login).to.equal('octocat');
                expect('githubId' in user, String(bad)).to.equal(false);
            }
        });
    });

    it('scans repositories with bounded parallelism and keeps repository order', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        handler = async url => {
            // Count only this scan's own pull listings: a straggling fetch from another spec in the
            // same mocha process must not inflate the concurrency measurement.
            if (url.includes('/files') || !/\/repos\/octocat\/repo-\d+\/pulls\?/.test(url)) {
                return json([]);
            }
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise(resolve => setTimeout(resolve, 10));
            inFlight--;
            const index = Number(/repo-(\d+)/.exec(url)?.[1]);
            return json([pull(index)]);
        };
        const pulls = await fetchGithubPullRequests('token', Array.from({ length: 10 }, (_, index) => repository(index)));
        expect(maxInFlight).to.equal(4);
        expect(pulls.map(item => item.repo)).to.deep.equal(Array.from({ length: 10 }, (_, index) => `repo-${index}`));
    });

    it('returns what it has once the overall deadline passes', async () => {
        handler = async (url, init) => {
            if (url.includes('repo-0/pulls') && !url.includes('/files')) {
                return json([pull(1)]);
            }
            if (url.includes('/files')) {
                return json([]);
            }
            // Every other repository hangs until aborted.
            return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
        };
        const started = Date.now();
        const pulls = await fetchGithubPullRequests('token', [repository(0), repository(1), repository(2)], 150);
        expect(Date.now() - started).to.be.below(2_000);
        expect(pulls.map(item => item.repo)).to.deep.equal(['repo-0']);
    });

    it('turns an HTML error page from the OAuth token endpoint into a clear error', async () => {
        handler = async () => new Response('<html>Unicorn!</html>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        let error: unknown;
        try {
            await exchangeGithubCode({ clientId: 'id', clientSecret: 'secret', callbackUrl: 'https://qaap.test/cb' } as QaapGithubOAuthConfig, 'code');
        } catch (err) {
            error = err;
        }
        expect((error as Error).message).to.equal('GitHub token exchange failed (HTTP 503, text/html).');
    });

    it('surfaces the OAuth error description from a JSON error', async () => {
        handler = async () => json({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
        let error: unknown;
        try {
            await exchangeGithubCode({ clientId: 'id', clientSecret: 'secret', callbackUrl: 'https://qaap.test/cb' } as QaapGithubOAuthConfig, 'code');
        } catch (err) {
            error = err;
        }
        expect((error as Error).message).to.equal('The code passed is incorrect or expired.');
    });

    // The allowed merge methods are cached per repository, so every test uses its own repository.
    let mergeRepoCounter = 0;
    let MERGE_INPUT = { owner: 'octocat', repo: 'hello', number: 7 };
    beforeEach(() => {
        MERGE_INPUT = { owner: 'octocat', repo: `hello-${++mergeRepoCounter}`, number: 7 };
    });

    async function mergeRejection(): Promise<Error> {
        try {
            await mergeGithubPullRequest('token', MERGE_INPUT);
        } catch (err) {
            return err as Error;
        }
        throw new Error('expected a rejection');
    }

    it('reports success when the merge call failed but the pull request is merged', async () => {
        const calls: string[] = [];
        handler = async (url, init) => {
            calls.push(`${init?.method ?? 'GET'} ${url}`);
            if (url.endsWith('/merge')) {
                throw new TypeError('fetch failed');
            }
            return json({ ...pull(7), state: 'closed', merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: 'abc123' });
        };
        const result = await mergeGithubPullRequest('token', MERGE_INPUT);
        expect(result).to.deep.equal({ merged: true, message: 'Pull request merged.', sha: 'abc123' });
        const repoUrl = `https://api.github.com/repos/octocat/${MERGE_INPUT.repo}`;
        expect(calls).to.deep.equal([
            `GET ${repoUrl}`,
            `PUT ${repoUrl}/pulls/7/merge`,
            `GET ${repoUrl}/pulls/7`,
        ]);
    });

    it('re-checks after a GitHub 5xx and says the pull request is still open', async () => {
        handler = async url => url.endsWith('/merge')
            ? json({ message: 'Server Error' }, 502)
            : json(pull(7));
        expect((await mergeRejection()).message).to.equal('Pull request #7 was not merged (Server Error). It is still open; try again.');
    });

    it('says the outcome is unknown when the re-check fails too', async () => {
        handler = async () => { throw new TypeError('fetch failed'); };
        expect((await mergeRejection()).message).to.contain('Could not confirm whether pull request #7 was merged');
    });

    it('does not re-check a definitive GitHub refusal', async () => {
        const calls: string[] = [];
        handler = async url => {
            calls.push(url);
            return url.endsWith('/merge') ? json({ message: 'Pull Request is not mergeable' }, 405) : json({});
        };
        expect((await mergeRejection()).message).to.equal('Pull Request is not mergeable');
        // Repository settings, then the merge; no re-read of the pull request.
        expect(calls.filter(url => url.endsWith('/merge'))).to.have.length(1);
        expect(calls.filter(url => url.includes('/pulls/7') && !url.endsWith('/merge'))).to.have.length(0);
    });

    function mergeMethodHandler(settings: Record<string, boolean>, bodies: string[], counts: { settings: number }): typeof handler {
        return async (url, init) => {
            if (url.endsWith('/merge')) {
                bodies.push(String(init?.body));
                return json({ merged: true, sha: 's', message: 'ok' });
            }
            counts.settings++;
            return json(settings);
        };
    }

    it('uses the first allowed merge method (merge, then squash, then rebase)', async () => {
        const cases: Array<[Record<string, boolean>, string]> = [
            [{}, 'merge'],
            [{ allow_merge_commit: false }, 'squash'],
            [{ allow_merge_commit: false, allow_squash_merge: false }, 'rebase'],
            [{ allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false }, 'merge'],
        ];
        for (const [settings, expected] of cases) {
            const bodies: string[] = [];
            handler = mergeMethodHandler(settings, bodies, { settings: 0 });
            const input = { owner: 'octocat', repo: `method-${++mergeRepoCounter}`, number: 1 };
            await mergeGithubPullRequest('token', input);
            expect(JSON.parse(bodies[0]).merge_method, JSON.stringify(settings)).to.equal(expected);
        }
    });

    it('reads the repository merge settings once and reuses them', async () => {
        const bodies: string[] = [];
        const counts = { settings: 0 };
        handler = mergeMethodHandler({ allow_merge_commit: false }, bodies, counts);
        await mergeGithubPullRequest('token', MERGE_INPUT);
        await mergeGithubPullRequest('token', MERGE_INPUT);
        expect(counts.settings).to.equal(1);
        expect(bodies.map(body => JSON.parse(body).merge_method)).to.deep.equal(['squash', 'squash']);
        // Only a caller that names a commit limits the merge to it.
        await mergeGithubPullRequest('token', { ...MERGE_INPUT, sha: 'abc' });
        expect(bodies.map(body => JSON.parse(body).sha)).to.deep.equal([undefined, undefined, 'abc']);
    });

    it('falls back to merge without caching when the settings cannot be read', async () => {
        const bodies: string[] = [];
        let settingsCalls = 0;
        handler = async (url, init) => {
            if (url.endsWith('/merge')) {
                bodies.push(String(init?.body));
                return json({ merged: true });
            }
            settingsCalls++;
            return json({ message: 'Not Found' }, 404);
        };
        await mergeGithubPullRequest('token', MERGE_INPUT);
        await mergeGithubPullRequest('token', MERGE_INPUT);
        expect(settingsCalls).to.equal(2);
        expect(bodies.map(body => JSON.parse(body).merge_method)).to.deep.equal(['merge', 'merge']);
    });

    it('reads the per-request timeout from QAAP_GITHUB_API_TIMEOUT_MS', () => {
        expect(resolveGithubApiTimeoutMs({})).to.equal(30_000);
        expect(resolveGithubApiTimeoutMs({ QAAP_GITHUB_API_TIMEOUT_MS: '5000' })).to.equal(5_000);
        expect(resolveGithubApiTimeoutMs({ QAAP_GITHUB_API_TIMEOUT_MS: 'nope' })).to.equal(30_000);
    });
});

describe('searchGithubPullRequests', () => {
    const originalFetch = globalThis.fetch;
    let handler: (url: string) => Promise<Response>;
    let lastUrl = '';

    beforeEach(() => {
        globalThis.fetch = ((input: RequestInfo | URL) => {
            lastUrl = String(input);
            return handler(lastUrl);
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('sends a sorted, paged search and maps items to partial summaries with merged state', async () => {
        handler = async () => new Response(JSON.stringify({
            total_count: 5000,
            incomplete_results: false,
            items: [
                {
                    number: 7, title: 'Merged one', html_url: 'https://github.com/octo/app/pull/7', updated_at: '2026-09-01T00:00:00Z',
                    state: 'closed', user: { login: 'octo' }, repository_url: 'https://api.github.com/repos/octo/app',
                    pull_request: { merged_at: '2026-09-01T00:00:00Z', html_url: 'https://github.com/octo/app/pull/7' },
                },
                {
                    number: 8, title: 'Closed one', html_url: 'https://github.com/acme/web/pull/8', updated_at: '2026-08-01T00:00:00Z',
                    state: 'closed', draft: false, user: { login: 'dev' }, repository_url: 'https://api.github.com/repos/acme/web',
                    pull_request: { merged_at: null },
                },
                { number: 9, title: 'An issue', state: 'open', updated_at: '2026-08-01T00:00:00Z', repository_url: 'https://api.github.com/repos/acme/web' },
            ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        const page = await searchGithubPullRequests('token', 'is:pr involves:octo', 2, 30);
        const url = new URL(lastUrl);
        expect(url.pathname).to.equal('/search/issues');
        expect(url.searchParams.get('q')).to.equal('is:pr involves:octo');
        expect(url.searchParams.get('sort')).to.equal('updated');
        expect(url.searchParams.get('order')).to.equal('desc');
        expect(url.searchParams.get('page')).to.equal('2');
        expect(page.totalCount).to.equal(1000);
        expect(page.pullRequests.map(pr => [pr.owner, pr.repo, pr.number, pr.state, pr.partial])).to.deep.equal([
            ['octo', 'app', 7, 'merged', true],
            ['acme', 'web', 8, 'closed', true],
        ]);
    });

    it('flags rate limits and treats pages past the search window as empty', async () => {
        handler = async () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
        let error: unknown;
        try {
            await searchGithubPullRequests('token', 'is:pr involves:octo', 1, 30);
        } catch (err) {
            error = err;
        }
        expect(error).to.be.instanceOf(GithubApiError);
        expect((error as GithubApiError).rateLimited).to.equal(true);

        handler = async () => new Response('{}', { status: 422 });
        expect((await searchGithubPullRequests('token', 'is:pr involves:octo', 40, 30)).pullRequests).to.deep.equal([]);
    });
});

describe('searchGithubIssues & fetchGithubIssueDetail', () => {
    const originalFetch = globalThis.fetch;
    let handler: (url: string) => Promise<Response>;
    let lastUrl = '';

    beforeEach(() => {
        globalThis.fetch = ((input: RequestInfo | URL) => {
            lastUrl = String(input);
            return handler(lastUrl);
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('searches non-PR issues and maps labels, assignees, and comments', async () => {
        handler = async () => new Response(JSON.stringify({
            total_count: 2,
            incomplete_results: false,
            items: [
                {
                    number: 42,
                    title: 'Fix login redirect',
                    body: 'Redirects to /login twice',
                    html_url: 'https://github.com/octo/app/issues/42',
                    created_at: '2026-10-01T00:00:00Z',
                    updated_at: '2026-10-02T00:00:00Z',
                    state: 'open',
                    comments: 3,
                    user: { login: 'octo', avatar_url: 'https://avatars.example/octo.png' },
                    labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'invalid', color: 'nothex' }],
                    assignees: [{ login: 'dev', avatar_url: 'https://avatars.example/dev.png' }],
                    repository_url: 'https://api.github.com/repos/octo/app',
                },
                {
                    number: 99,
                    title: 'PR should be filtered',
                    html_url: 'https://github.com/octo/app/pull/99',
                    updated_at: '2026-10-02T00:00:00Z',
                    state: 'open',
                    repository_url: 'https://api.github.com/repos/octo/app',
                    pull_request: { html_url: 'https://github.com/octo/app/pull/99' },
                },
            ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

        const page = await searchGithubIssues('token', {
            query: 'is:issue is:open repo:octo/app',
            sort: 'created',
            order: 'desc',
            page: 1,
            perPage: 30,
        });
        const url = new URL(lastUrl);
        expect(url.pathname).to.equal('/search/issues');
        expect(url.searchParams.get('q')).to.equal('is:issue is:open repo:octo/app');
        expect(url.searchParams.get('sort')).to.equal('created');
        expect(url.searchParams.get('order')).to.equal('desc');
        expect(page.totalCount).to.equal(2);
        expect(page.issues).to.have.lengthOf(1);
        expect(page.issues[0]).to.deep.equal({
            owner: 'octo',
            repo: 'app',
            number: 42,
            title: 'Fix login redirect',
            body: 'Redirects to /login twice',
            state: 'open',
            author: 'octo',
            authorAvatarUrl: 'https://avatars.example/octo.png',
            labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'invalid', color: undefined }],
            assignees: [{ login: 'dev', avatarUrl: 'https://avatars.example/dev.png' }],
            comments: 3,
            htmlUrl: 'https://github.com/octo/app/issues/42',
            createdAt: '2026-10-01T00:00:00Z',
            updatedAt: '2026-10-02T00:00:00Z',
        });
    });

    it('loads issue detail alongside comments', async () => {
        handler = async url => {
            if (url.endsWith('/comments?per_page=100')) {
                return new Response(JSON.stringify([
                    {
                        id: 101,
                        body: 'Reproduced locally.',
                        html_url: 'https://github.com/octo/app/issues/42#issuecomment-101',
                        created_at: '2026-10-02T01:00:00Z',
                        updated_at: '2026-10-02T01:00:00Z',
                        user: { login: 'dev', avatar_url: 'https://avatars.example/dev.png' },
                    },
                ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({
                number: 42,
                title: 'Fix login redirect',
                body: 'Full body',
                html_url: 'https://github.com/octo/app/issues/42',
                created_at: '2026-10-01T00:00:00Z',
                updated_at: '2026-10-02T00:00:00Z',
                state: 'open',
                comments: 1,
                user: { login: 'octo' },
                labels: [],
                assignees: [],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        const detail = await fetchGithubIssueDetail('token', 'octo', 'app', 42);
        expect(detail.issue.number).to.equal(42);
        expect(detail.issue.body).to.equal('Full body');
        expect(detail.comments).to.deep.equal([{
            id: 101,
            author: 'dev',
            authorAvatarUrl: 'https://avatars.example/dev.png',
            body: 'Reproduced locally.',
            createdAt: '2026-10-02T01:00:00Z',
            updatedAt: '2026-10-02T01:00:00Z',
            htmlUrl: 'https://github.com/octo/app/issues/42#issuecomment-101',
        }]);
    });
});

describe('pull request detail extras (checks, reviews, timeline)', () => {
    const originalFetch = globalThis.fetch;
    const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('merges check runs and commit statuses by name, keeping run states', async () => {
        globalThis.fetch = (async (input: RequestInfo | URL) => String(input).includes('/check-runs')
            ? json({ check_runs: [
                { name: 'Build', status: 'completed', conclusion: 'success', html_url: 'https://ci/build' },
                { name: 'Lint', status: 'in_progress', conclusion: null },
            ] })
            : json({ statuses: [{ context: 'Build', state: 'failure' }, { context: 'deploy/preview', state: 'pending' }] })) as typeof fetch;
        const checks = await fetchGithubPullRequestChecks('token', 'o', 'r', 'abc');
        expect(checks).to.deep.equal([
            { name: 'Build', status: 'completed', conclusion: 'success', url: 'https://ci/build' },
            { name: 'Lint', status: 'in_progress', conclusion: undefined, url: undefined },
            { name: 'deploy/preview', status: 'in_progress', conclusion: undefined, url: undefined },
        ]);
    });

    it('rolls GitHub Actions check runs up into the detail tests state, so a green job reads as passing', async () => {
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/check-runs')) {
                return json({ check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }] });
            }
            if (url.includes('/status?')) {
                return json({ statuses: [] });
            }
            if (url.endsWith('/pulls/7')) {
                return json({
                    number: 7, title: 'Task', state: 'open', draft: false, body: null,
                    head: { ref: 'task/7', sha: 'abc' }, base: { ref: 'main' }, user: { login: 'ana' },
                    changed_files: 1, additions: 2, deletions: 0, updated_at: '2026-12-01T00:00:00Z', html_url: 'https://github.com/o/r/pull/7',
                });
            }
            return json([]);
        }) as typeof fetch;
        const detail = await fetchGithubPullRequestDetail('token', 'o', 'r', 7);
        expect(detail.checks).to.deep.equal([{ name: 'build', status: 'completed', conclusion: 'success', url: undefined, appSlug: 'github-actions' }]);
        expect(detail.tests).to.equal('passing');
    });

    it('maps checks to the tests state: running beats failing, failing beats passing, none stays unknown', async () => {
        globalThis.fetch = (async (input: RequestInfo | URL) => String(input).includes('/check-runs')
            ? json({ check_runs: [{ name: 'Build', status: 'completed', conclusion: 'success' }] })
            : json({ statuses: [] })) as typeof fetch;
        const passing = await fetchGithubPullRequestChecks('token', 'o', 'r', 'abc');
        expect(githubPullRequestTestsFromChecks(passing)).to.equal('passing');
        expect(githubPullRequestTestsFromChecks([...passing, { name: 'Lint', status: 'completed', conclusion: 'failure' }])).to.equal('failing');
        expect(githubPullRequestTestsFromChecks([{ name: 'Lint', status: 'completed', conclusion: 'failure' }, { name: 'Deploy', status: 'in_progress' }]))
            .to.equal('pending');
        expect(githubPullRequestTestsFromChecks([{ name: 'Lint', status: 'completed', conclusion: 'skipped' }])).to.equal('passing');
        expect(githubPullRequestTestsFromChecks([])).to.equal('unknown');
        expect(githubPullRequestTestsFromChecks(undefined)).to.equal('unknown');
    });

    it('keeps the latest meaningful review per reviewer', async () => {
        globalThis.fetch = (async () => json([
            { user: { login: 'ana' }, state: 'APPROVED' },
            { user: { login: 'ana' }, state: 'COMMENTED' },
            { user: { login: 'bo' }, state: 'CHANGES_REQUESTED' },
            { user: { login: 'cy' }, state: 'PENDING' },
        ])) as typeof fetch;
        const reviews = await fetchGithubPullRequestReviews('token', 'o', 'r', 1);
        expect(reviews.map(review => `${review.login}:${review.state}`)).to.deep.equal(['ana:approved', 'bo:changes_requested']);
    });

    it('reads every changed file with its whole diff, both line numbers and the renamed path', async () => {
        const patch = '@@ -1,3 +1,3 @@ function a()\n one\n--- two\n+++ 2\n three\n\\ No newline at end of file';
        const asked: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const page = new URL(String(input)).searchParams.get('page');
            asked.push(page!);
            return json(page === '1'
                ? Array.from({ length: 100 }, (_, index) => ({ filename: `f${index}`, status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' }))
                : [{ filename: 'new.ts', previous_filename: 'old.ts', status: 'renamed', additions: 1, deletions: 1, patch }, { filename: 'logo.png', status: 'modified', additions: 0, deletions: 0 }]);
        }) as typeof fetch;
        const { files, truncated } = await fetchGithubPullRequestDiff('token', 'o', 'r', 1);
        expect(asked).to.deep.equal(['1', '2']);
        expect(truncated).to.equal(undefined);
        expect(files).to.have.length(102);
        expect(files[100]).to.deep.equal({
            path: 'new.ts', previousPath: 'old.ts', status: 'renamed', adds: 1, dels: 1, lines: [
                { t: 'hunk', o: 1, n: 1, s: 'function a()' }, { t: 'ctx', o: 1, n: 1, s: 'one' },
                { t: 'del', o: 2, s: '-- two' }, { t: 'add', n: 2, s: '++ 2' }, { t: 'ctx', o: 3, n: 3, s: 'three' },
            ],
        });
        expect(files[101].lines).to.deep.equal([]);
    });

    it('maps timeline events and drops unknown ones', async () => {
        globalThis.fetch = (async () => json([
            { event: 'committed', message: 'fix: thing\n\nbody', author: { name: 'Ana', date: '2026-11-13T10:00:00Z' } },
            { event: 'commented', actor: { login: 'bo' }, body: 'LGTM', created_at: '2026-11-13T11:00:00Z' },
            { event: 'reviewed', user: { login: 'cy' }, state: 'approved', submitted_at: '2026-11-13T12:00:00Z' },
            { event: 'subscribed', actor: { login: 'zz' } },
        ])) as typeof fetch;
        const timeline = await fetchGithubPullRequestTimeline('token', 'o', 'r', 1);
        expect(timeline.map(event => `${event.kind}:${event.actor}:${event.text ?? ''}:${event.reviewState ?? ''}`)).to.deep.equal([
            'committed:Ana:fix: thing:',
            'commented:bo:LGTM:',
            'reviewed:cy::approved',
        ]);
    });
});

describe('PR autofix reads (newest pages, permission, job log)', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('parses the last page of a Link header', () => {
        expect(parseGithubLastPage('<https://api.github.com/x?per_page=100&page=2>; rel="next", <https://api.github.com/x?per_page=100&page=4>; rel="last"'))
            .to.equal(4);
        expect(parseGithubLastPage(undefined)).to.equal(undefined);
        expect(parseGithubLastPage('<https://api.github.com/x?page=2>; rel="next"')).to.equal(undefined);
    });

    it('reads the last two pages of reviews and comments, so items past the first 100 are seen', async () => {
        const requested: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            requested.push(`${url.pathname}?page=${url.searchParams.get('page')}`);
            const page = Number(url.searchParams.get('page'));
            const link = `<${url.origin}${url.pathname}?per_page=100&page=3>; rel="last"`;
            const kind = url.pathname.endsWith('/reviews') ? 'review' : url.pathname.includes('/issues/') ? 'issue' : 'inline';
            const items = [{
                id: page * 1000 + (kind === 'inline' ? 1 : 0), user: { login: 'bob', type: 'User' }, author_association: 'member',
                body: `${kind} ${page}`, state: 'COMMENTED', ...(kind === 'inline' ? { path: 'a.ts', line: 3 } : {}),
            }];
            return new Response(JSON.stringify(items), { status: 200, headers: { 'content-type': 'application/json', link } });
        }) as typeof fetch;
        const reviews = await fetchGithubPullRequestReviewRecords('token', 'o', 'r', 5);
        expect(reviews.map(review => review.body)).to.deep.equal(['review 2', 'review 3']);
        expect(reviews[0]).to.include({ author: 'bob', authorType: 'User', authorAssociation: 'MEMBER' });
        const comments = await fetchGithubPullRequestComments('token', 'o', 'r', 5);
        expect(comments.map(comment => `${comment.kind}:${comment.body}`)).to.deep.equal(['issue:issue 2', 'issue:issue 3', 'review:inline 2', 'review:inline 3']);
        expect(requested.filter(path => path.endsWith('/reviews?page=1'))).to.have.length(1);
    });

    it('maps collaborator permissions, with a non-collaborator as none', async () => {
        globalThis.fetch = (async (input: RequestInfo | URL) => String(input).includes('/collaborators/ghost/')
            ? new Response('{"message":"Not Found"}', { status: 404 })
            : new Response(JSON.stringify({ permission: 'write', role_name: 'maintain' }), { status: 200 })) as typeof fetch;
        expect(await fetchGithubCollaboratorPermission('token', 'o', 'r', 'bob')).to.equal('write');
        expect(await fetchGithubCollaboratorPermission('token', 'o', 'r', 'ghost')).to.equal('none');
    });

    it('follows the job log redirect without sending the token to the blob host and keeps only the tail', async () => {
        const calls: { url: string; auth?: string }[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            calls.push({ url: String(input), auth: headers.Authorization });
            if (String(input).includes('/actions/jobs/9/logs')) {
                return new Response(undefined, { status: 302, headers: { location: 'https://blob.example/log?sig=1' } });
            }
            return new Response('a'.repeat(100) + 'THE END', { status: 200 });
        }) as typeof fetch;
        const tail = await fetchGithubActionsJobLogTail('secret-token', 'o', 'r', 9, 10);
        expect(tail).to.deep.equal({ text: 'aaaTHE END', truncated: true });
        expect(calls[0].auth).to.equal('Bearer secret-token');
        expect(calls[1]).to.deep.equal({ url: 'https://blob.example/log?sig=1', auth: undefined });
    });
});

describe('pickGithubOpenPullRequestNumber', () => {
    it('answers only with an open pull request, never a closed or merged one', () => {
        expect(pickGithubOpenPullRequestNumber([{ number: 9, state: 'closed' }, { number: 8, state: 'merged' }])).to.equal(undefined);
        expect(pickGithubOpenPullRequestNumber([{ number: 9, state: 'closed' }, { number: 4, state: 'open' }])).to.equal(4);
        expect(pickGithubOpenPullRequestNumber([])).to.equal(undefined);
    });
});

describe('pickGithubPullRequestNumberForBranch', () => {
    it('answers with no pull request for a branch that has none', () => {
        expect(pickGithubPullRequestNumberForBranch([])).to.equal(undefined);
    });

    it('prefers an open pull request over a more recently updated closed one', () => {
        expect(pickGithubPullRequestNumberForBranch([
            { number: 9, state: 'closed' },
            { number: 4, state: 'open' },
        ])).to.equal(4);
    });

    it('falls back to the most recently updated pull request (GitHub order) when none is open', () => {
        expect(pickGithubPullRequestNumberForBranch([
            { number: 12, state: 'closed' },
            { number: 7, state: 'closed' },
        ])).to.equal(12);
    });
});

describe('GitHub Actions run and job ids, and the re-run of failed jobs', () => {
    let savedFetch: typeof fetch;
    beforeEach(() => { savedFetch = globalThis.fetch; });
    afterEach(() => { globalThis.fetch = savedFetch; });

    it('reads the workflow run and the job from an Actions check run URL, never the check run id', () => {
        expect(githubActionsRunAndJobIds('https://github.com/o/r/actions/runs/123/job/456')).to.deep.equal({ workflowRunId: 123, jobId: 456 });
        expect(githubActionsRunAndJobIds('https://github.com/o/r/runs/7')).to.deep.equal({});
        expect(githubActionsRunAndJobIds(undefined)).to.deep.equal({});
    });

    it('asks GitHub to re-run only the failed jobs of the run, with the user token', async () => {
        const calls: { url: string; method?: string; auth?: string }[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            calls.push({ url: String(input), method: init?.method, auth: headers.Authorization });
            return new Response(undefined, { status: 201 });
        }) as typeof fetch;
        await rerunGithubWorkflowRunFailedJobs('secret-token', 'o', 'r', 99);
        expect(calls).to.have.length(1);
        expect(calls[0].url.endsWith('/repos/o/r/actions/runs/99/rerun-failed-jobs')).to.equal(true);
        expect(calls[0].method).to.equal('POST');
        expect(calls[0].auth).to.equal('Bearer secret-token');
    });

    it('reports a refused re-run with the status GitHub answered', async () => {
        globalThis.fetch = (async () => new Response('{"message":"Forbidden"}', { status: 403 })) as typeof fetch;
        try {
            await rerunGithubWorkflowRunFailedJobs('token', 'o', 'r', 1);
            expect.fail('a refused re-run must reject');
        } catch (error) {
            expect(error).to.be.instanceOf(GithubApiError);
            expect((error as GithubApiError).status).to.equal(403);
        }
    });
});
