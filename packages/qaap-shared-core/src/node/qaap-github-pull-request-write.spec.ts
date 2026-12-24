// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Request, Response as ExpressResponse } from '@theia/core/shared/express';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';

describe('publishing on a pull request', () => {

    const originalFetch = globalThis.fetch;
    let calls: Array<{ readonly method: string; readonly path: string; readonly body: unknown }>;
    let answer: (method: string, path: string) => { readonly status: number; readonly body: unknown };
    let auth: unknown;

    beforeEach(() => {
        calls = [];
        answer = () => ({ status: 200, body: { id: 1 } });
        auth = { kind: 'authenticated', userLogin: 'ana', session: { accessToken: 'token', user: { login: 'ana' } } };
        globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
            const method = init?.method ?? 'GET';
            const path = new URL(String(input)).pathname;
            calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
            const { status, body } = answer(method, path);
            return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        }) as typeof fetch;
    });
    afterEach(() => { globalThis.fetch = originalFetch; });

    const send = async (body: object): Promise<{ status: number; body: { error?: string; published?: boolean } }> => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { authenticateGithub: async () => auth, reportDesktopCredentialRejected: () => false, pullRequestSearch: { invalidateUser: () => undefined } });
        const result = { status: 200, body: {} };
        const res = { status(code: number) { result.status = code; return res; }, json(value: object) { result.body = value; return res; } };
        await (endpoint as unknown as { handleWriteGithubPullRequest(req: Request, res: ExpressResponse): Promise<void> })
            .handleWriteGithubPullRequest({ body } as Request, res as unknown as ExpressResponse);
        return result;
    };
    const target = { owner: 'octo', repo: 'demo', number: 7 };

    it('publishes a comment, and each review verdict', async () => {
        expect((await send({ ...target, action: 'comment', body: ' hi ' })).body.published).to.equal(true);
        await send({ ...target, action: 'review', verdict: 'approve', body: '' });
        await send({ ...target, action: 'review', verdict: 'request_changes', body: 'no' });
        expect(calls).to.deep.equal([
            { method: 'POST', path: '/repos/octo/demo/issues/7/comments', body: { body: 'hi' } },
            { method: 'POST', path: '/repos/octo/demo/pulls/7/reviews', body: { event: 'APPROVE' } },
            { method: 'POST', path: '/repos/octo/demo/pulls/7/reviews', body: { event: 'REQUEST_CHANGES', body: 'no' } },
        ]);
    });

    it('saves a description only over the text the edit started from', async () => {
        answer = () => ({ status: 200, body: { number: 7, title: 't', body: 'one\r\ntwo', head: { ref: 'a', sha: 's' }, base: { ref: 'b' } } });
        expect((await send({ ...target, action: 'description', body: 'three', previousBody: 'one\ntwo' })).status).to.equal(200);
        expect(calls.map(call => call.method)).to.deep.equal(['GET', 'PATCH']);
        expect(calls[1].body).to.deep.equal({ body: 'three' });
        calls = [];
        const refused = await send({ ...target, action: 'description', body: 'three', previousBody: 'older' });
        expect(refused.status).to.equal(409);
        expect(calls.map(call => call.method)).to.deep.equal(['GET']);
    });

    it('passes on why GitHub refused', async () => {
        answer = () => ({ status: 422, body: { message: 'Unprocessable Entity', errors: ['Can not approve your own pull request'] } });
        expect(await send({ ...target, action: 'review', verdict: 'approve', body: '' }))
            .to.deep.equal({ status: 422, body: { error: 'Can not approve your own pull request' } });
    });

    it('asks GitHub nothing for a bad request or without a session', async () => {
        const bad = [
            { ...target, action: 'comment', body: '  ' },
            { ...target, action: 'review', verdict: 'comment', body: '' },
            { ...target, action: 'review', verdict: 'dismiss', body: 'x' },
            { ...target, action: 'description', body: 'x' },
            { ...target, owner: '../x', action: 'comment', body: 'x' },
            { ...target, number: 0, action: 'comment', body: 'x' },
            { ...target, action: 'comment', body: 'x'.repeat(65_537) },
        ];
        for (const body of bad) {
            expect((await send(body)).status, JSON.stringify(body).slice(0, 90)).to.equal(400);
        }
        auth = { kind: 'unauthorized' };
        expect((await send({ ...target, action: 'comment', body: 'x' })).status).to.equal(401);
        auth = { kind: 'skip' };
        expect((await send({ ...target, action: 'comment', body: 'x' })).status).to.equal(503);
        expect(calls).to.deep.equal([]);
    });
});
