// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';

interface FakeResponse {
    statusCode?: number;
    body?: unknown;
    writableFinished: boolean;
    once(event: string, listener: () => void): void;
    status(code: number): { json(body: unknown): void };
    json(body: unknown): void;
}

interface PullRequestDetailEndpoint {
    handleGithubPullRequestDetail(req: unknown, res: FakeResponse): Promise<void>;
}

interface RecordedRequest {
    url: string;
    authorization: string | undefined;
}

const DESKTOP_TOKEN = 'gho_desktopCredentialToken';

// Live desktop case: the PR detail of a sandbox pull request whose only Actions check is green showed
// "No CI checks reported" and no checks, reviews or timeline. The detail must read the checks with the
// same desktop credential the PR list uses, and a pull request whose checks are green is passing.
describe('QaapGithubOauthEndpoint PR detail on the desktop without a Qaap GitHub session', () => {

    const originalFetch = globalThis.fetch;
    let requests: RecordedRequest[];
    let credentialAnswer: { accessToken: string; user: { provider: 'github'; login: string }; source: 'gh-cli' } | undefined;
    let endpoint: PullRequestDetailEndpoint;

    const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

    const makeRes = (): FakeResponse => {
        const res: FakeResponse = {
            writableFinished: false,
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (body: unknown) => { res.body = body; res.writableFinished = true; } };
            },
            json(body: unknown) {
                res.statusCode = 200;
                res.body = body;
                res.writableFinished = true;
            },
        };
        return res;
    };

    const detail = async (): Promise<FakeResponse> => {
        const res = makeRes();
        await endpoint.handleGithubPullRequestDetail({ query: { owner: 'qa-sandbox', repo: 'notes-dev', number: '7' } }, res);
        return res;
    };

    beforeEach(() => {
        requests = [];
        credentialAnswer = { accessToken: DESKTOP_TOKEN, user: { provider: 'github', login: 'octo' }, source: 'gh-cli' };
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const headers = new Headers(init?.headers);
            requests.push({ url, authorization: headers.get('authorization') ?? undefined });
            if (url.endsWith('/pulls/7')) {
                return json({
                    number: 7, title: 'Task', state: 'open', draft: false, body: null,
                    head: { ref: 'qaap/task/7', sha: 'abc123' }, base: { ref: 'main' }, user: { login: 'octo' },
                    changed_files: 1, additions: 2, deletions: 0, updated_at: '2026-12-01T00:00:00Z',
                    html_url: 'https://github.com/qa-sandbox/notes-dev/pull/7',
                });
            }
            if (url.includes('/check-runs')) {
                return json({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }] });
            }
            if (url.includes('/commits/abc123/status')) {
                return json({ statuses: [] });
            }
            // Files, reviews and the timeline: nothing to show.
            return json([]);
        }) as typeof fetch;

        const instance = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(instance, {
            auth: {
                authenticate: () => ({ kind: 'skip', userLogin: '_dev' }),
                logSecurityEvent: () => undefined,
            },
            desktopCredential: {
                resolve: async () => credentialAnswer,
                reportRejected: () => undefined,
                isEnabled: () => true,
            },
        });
        endpoint = instance as unknown as PullRequestDetailEndpoint;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('reads the checks with the desktop credential and reports the green Actions check as passing', async () => {
        const res = await detail();

        expect(res.statusCode).to.equal(200);
        const pullRequest = (res.body as { pullRequest: { checks: { name: string; conclusion?: string }[]; tests: string } }).pullRequest;
        expect(pullRequest.checks.map(check => [check.name, check.conclusion])).to.deep.equal([['test', 'success']]);
        expect(pullRequest.tests).to.equal('passing');
        const checkRuns = requests.find(request => request.url.includes('/check-runs'));
        expect(checkRuns?.authorization).to.equal(`Bearer ${DESKTOP_TOKEN}`);
    });

    it('answers sign-in required, not an empty detail, when no desktop credential resolves', async () => {
        credentialAnswer = undefined;

        const res = await detail();

        expect(res.statusCode).to.equal(503);
        expect(requests.some(request => request.url.includes('/pulls/7'))).to.equal(false);
    });
});
