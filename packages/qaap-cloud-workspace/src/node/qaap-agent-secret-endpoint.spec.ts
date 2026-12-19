// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import express = require('@theia/core/shared/express');
import * as http from 'http';
import type { AddressInfo } from 'net';
import {
    QAAP_AGENT_SECRET_API_PATH,
    QAAP_AGENT_SECRET_ROUTES,
    QAAP_SECRET_ERROR_MESSAGES,
    QAAP_SECRET_USAGE_HINT,
    QAAP_SECRET_WAIT_MAX_SEC,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentSecretEndpoint } from './qaap-agent-secret-endpoint';
import { QaapAgentSecretService } from './qaap-agent-secret-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

const REQUEST = `${QAAP_AGENT_SECRET_API_PATH}${QAAP_AGENT_SECRET_ROUTES.request}`;
const CONSUME = `${QAAP_AGENT_SECRET_API_PATH}${QAAP_AGENT_SECRET_ROUTES.consume}`;
const START = `${QAAP_AGENT_SECRET_API_PATH}${QAAP_AGENT_SECRET_ROUTES.start}`;
const WAIT = `${QAAP_AGENT_SECRET_API_PATH}${QAAP_AGENT_SECRET_ROUTES.wait}`;

interface Reply {
    readonly status: number;
    readonly text: string;
    readonly body: Record<string, unknown>;
    readonly cacheControl: string | null;
}

describe('QaapAgentSecretEndpoint', () => {
    let server: http.Server;
    let baseUrl: string;
    let tokens: QaapToolGateTokenService;
    let secrets: QaapAgentSecretService;
    let tasks: Map<string, Record<string, unknown>>;
    let taskToConversation: Map<string, { conversationId: string }>;
    let conversations: Map<string, Record<string, unknown>>;

    async function send(path: string, payload: string, token?: string): Promise<Reply> {
        const res = await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(token ? { [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: token } : {}),
            },
            body: payload,
        });
        const text = await res.text();
        let body: Record<string, unknown> = {};
        try {
            body = JSON.parse(text) as Record<string, unknown>;
        } catch {
            // Not JSON: the assertions look at `text`.
        }
        return { status: res.status, text, body, cacheControl: res.headers.get('cache-control') };
    }

    function post(path: string, body: unknown, token?: string): Promise<Reply> {
        return send(path, JSON.stringify(body), token);
    }

    /** Waits until the task has a pending card, then returns its id. */
    async function waitForCard(taskId = 't1'): Promise<string> {
        for (let i = 0; i < 400; i++) {
            const [card] = secrets.listPending(taskId);
            if (card) {
                return card.id;
            }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw new Error('no card');
    }

    function attachTask(taskId = 't1', extra: Record<string, unknown> = {}): void {
        tasks.set(taskId, { id: taskId, cwd: '/repo', ...extra });
        taskToConversation.set(taskId, { conversationId: 'c1' });
    }

    /** A delegated helper's task (conversation c2, parent conversation c1); attended through `viaTaskId` when given. */
    function attachHelper(taskId: string, viaTaskId: string | undefined): void {
        tasks.set(taskId, { id: taskId, cwd: '/repo', delegationRole: 'child', ...(viaTaskId ? { secretAttendedViaParentTaskId: viaTaskId } : {}) });
        taskToConversation.set(taskId, { conversationId: 'c2' });
        conversations.set('c2', { id: 'c2', parentConversationId: 'c1', title: 'Helper  title', agentId: 'claude', worktreeBranch: 'qaap/helper' });
    }

    /** The task that attends a helper: started by a person (owned by `alice` unless `ownerLogin` says otherwise), in the given state. */
    function attachParent(taskId: string, startedByPerson: boolean | undefined, state = 'running', ownerLogin = 'alice'): void {
        tasks.set(taskId, { id: taskId, cwd: '/repo', ownerLogin, startedByPerson, state });
    }

    before(async () => {
        tokens = new QaapToolGateTokenService();
        secrets = new QaapAgentSecretService();
        tasks = new Map();
        taskToConversation = new Map();
        conversations = new Map();
        const endpoint = new QaapAgentSecretEndpoint();
        Object.assign(endpoint, {
            tokens,
            secrets,
            store: {
                taskToConversation,
                findTaskById: (id: string) => tasks.get(id),
                get: (id: string) => conversations.get(id),
                setSecretRequestPendingProvider: (): void => undefined,
                noteSecretRequestPending: (): void => undefined,
            },
            env: () => ({}),
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
        tasks.clear();
        taskToConversation.clear();
        conversations.clear();
        attachTask();
        // The CLI was staged for the task: request_secret is usable (see the 'no consume token' case).
        tokens.issueAgentSecretConsume('t1', 'alice', '/repo');
    });

    afterEach(() => {
        secrets.releaseTask('t1');
        secrets.releaseTask('t2');
    });

    after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    describe('authentication', () => {
        it('answers 401 without a token or with an unknown one', async () => {
            const missing = await post(REQUEST, { label: 'Sudo', reason: 'install' });
            expect(missing.status).to.equal(401);
            expect(missing.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES.unauthorized, code: 'unauthorized' });
            const unknown = await post(REQUEST, { label: 'Sudo', reason: 'install' }, 'f'.repeat(64));
            expect(unknown.status).to.equal(401);
        });

        it('refuses a token without the secret scope, and the scopes do not cross', async () => {
            const preview = tokens.issueAgentMcp('t1', 'alice', '/repo', ['preview'])!;
            const forRequest = await post(REQUEST, { label: 'Sudo', reason: 'install' }, preview.token);
            expect(forRequest.status).to.equal(403);
            expect(forRequest.body.code).to.equal('forbidden');

            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const forConsume = await post(CONSUME, { refs: ['qsr_' + '0'.repeat(32)] }, mcp.token);
            expect(forConsume.status).to.equal(403);

            const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
            const asRequest = await post(REQUEST, { label: 'Sudo', reason: 'install' }, consume.token);
            expect(asRequest.status).to.equal(403);
        });

        it('refuses a token of another tenant on a tenant backend', () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            // A tenant backend serving `bob` refuses a token that was issued to `alice`'s task.
            const endpoint = new QaapAgentSecretEndpoint();
            Object.assign(endpoint, {
                tokens,
                secrets,
                store: { taskToConversation, findTaskById: (id: string) => tasks.get(id) },
                env: () => ({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'bob' }),
            });
            const req = { header: () => mcp.token };
            expect(endpoint['authenticate'](req as never, 'secret')).to.deep.equal({ ok: false, code: 'forbidden' });
        });

        it('refuses request_secret when the CLI was not staged (no secret-consume token), before anything is parked', async () => {
            // revoke() drops the task's consume token as well; only the MCP token is issued again.
            tokens.revoke('t1');
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const reply = await post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token);
            expect(reply.status).to.equal(403);
            expect(reply.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES.forbidden, code: 'forbidden' });
            expect(secrets.listPending('t1')).to.have.length(0);
        });

        it('refuses a helper that no person attended, and a read-only task, before anything is parked', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            attachHelper('t1', undefined);
            const helper = await post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token);
            expect(helper.status).to.equal(403);
            expect(helper.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES.forbidden, code: 'forbidden' });

            attachTask('t1', { readOnlyWorkspace: true });
            const readOnly = await post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token);
            expect(readOnly.status).to.equal(403);
            expect(secrets.listPending('t1')).to.have.length(0);
        });
    });

    describe('helpers attended through a parent', () => {
        it('parks a helper\'s request with the helper\'s server-side label and the parent conversation, and returns the ref', async () => {
            attachParent('p1', true);
            attachHelper('t1', 'p1');
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const pending = post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token);
            const id = await waitForCard();
            expect(secrets.listPending('t1')[0].requester).to.deep.equal({ title: 'Helper title', agent: 'claude', branch: 'qaap/helper' });
            expect(secrets.hasPendingForConversation('c1')).to.equal(true);
            secrets.submit('alice', 't1', id, { values: { value: 'helper-value' } });
            const reply = await pending;
            expect(reply.status).to.equal(200);
            expect(reply.body.status).to.equal('provided');
            expect(reply.text).to.not.include('helper-value');
        });

        it('refuses a helper whose parent was not started by a person, is no longer live, or is missing', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            attachParent('p1', undefined);
            attachHelper('t1', 'p1');
            expect((await post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token)).status).to.equal(403);

            attachParent('p1', true, 'completed');
            expect((await post(START, { label: 'Sudo', reason: 'install' }, mcp.token)).status).to.equal(403);

            attachHelper('t1', 'p-missing');
            expect((await post(START, { label: 'Sudo', reason: 'install' }, mcp.token)).status).to.equal(403);
            expect(secrets.listPending('t1')).to.have.length(0);
        });

        it('refuses a helper whose attended parent belongs to another login', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            attachParent('p1', true, 'running', 'bob');
            attachHelper('t1', 'p1');
            expect((await post(START, { label: 'Sudo', reason: 'install' }, mcp.token)).status).to.equal(403);
            expect(secrets.listPending('t1')).to.have.length(0);
        });

        it('a person typed into a helper\'s conversation after its parent ended is a top-level turn: no parent check, no helper framing', async () => {
            // The helper's conversation (c2, parent c1) with a turn a person started; its parent task p1 has ended.
            conversations.set('c2', { id: 'c2', parentConversationId: 'c1', title: 'Helper title', agentId: 'claude', worktreeBranch: 'qaap/helper' });
            attachParent('p1', true, 'completed');
            attachTask('t1', { startedByPerson: true });
            taskToConversation.set('t1', { conversationId: 'c2' });
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const started = await post(START, { label: 'Sudo', reason: 'install' }, mcp.token);
            expect(started.status).to.equal(200);
            expect(started.body.status).to.equal('pending');
            const [card] = secrets.listPending('t1');
            expect(card.requester).to.equal(undefined);
            expect(card.fromHelper).to.equal(undefined);
            expect(secrets.hasPendingForConversation('c1')).to.equal(false);
            secrets.releaseTask('t1');
        });
    });

    describe('start and wait', () => {
        it('start parks at once and answers the request id; wait is pending, then the ref once, then 410', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const started = await post(START, { label: 'Sudo', reason: 'install' }, mcp.token);
            expect(started.status).to.equal(200);
            expect(started.cacheControl).to.equal('no-store');
            expect(started.body.status).to.equal('pending');
            expect(started.body.requestId).to.match(/^[0-9a-f]{32}$/);
            expect(started.body.expiresAt).to.be.a('number');
            const requestId = started.body.requestId as string;

            const waiting = await post(WAIT, { requestId, waitSec: 0.05 }, mcp.token);
            expect(waiting.status).to.equal(200);
            expect(waiting.body).to.deep.equal({ status: 'pending' });
            expect(waiting.cacheControl).to.equal('no-store');

            secrets.submit('alice', 't1', requestId, { values: { value: 'cli-value' } });
            const provided = await post(WAIT, { requestId, waitSec: 1 }, mcp.token);
            expect(provided.status).to.equal(200);
            expect(provided.body.status).to.equal('provided');
            expect(provided.body.secretRef).to.match(/^qsr_[0-9a-f]{32}$/);
            expect(provided.body.usage).to.equal(QAAP_SECRET_USAGE_HINT);
            expect(provided.text).to.not.include('cli-value');

            const again = await post(WAIT, { requestId, waitSec: 1 }, mcp.token);
            expect(again.status).to.equal(410);
            expect(again.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES['used-or-expired'], code: 'used-or-expired' });
        });

        it('answers 409 with the cancelled message when the user declines a started request', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const started = await post(START, { label: 'Sudo', reason: 'install' }, mcp.token);
            const requestId = started.body.requestId as string;
            secrets.cancel('alice', 't1', requestId);
            const reply = await post(WAIT, { requestId, waitSec: 1 }, mcp.token);
            expect(reply.status).to.equal(409);
            expect(reply.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES.cancelled, code: 'cancelled' });
        });

        it('answers 410 for a request id that belongs to another task, without revealing it', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const started = await post(START, { label: 'Sudo', reason: 'install' }, mcp.token);
            const requestId = started.body.requestId as string;
            attachTask('t2');
            const other = tokens.issueAgentMcp('t2', 'alice', '/repo', ['secret'])!;
            const reply = await post(WAIT, { requestId, waitSec: 1 }, other.token);
            expect(reply.status).to.equal(410);
            expect(reply.body.code).to.equal('used-or-expired');
            expect(secrets.listPending('t1')).to.have.length(1);
        });

        it('validates the request id and the wait length before waiting', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const requestId = (await post(START, { label: 'Sudo', reason: 'install' }, mcp.token)).body.requestId as string;
            for (const body of [{ requestId: 'not-hex' }, { requestId: requestId.toUpperCase() }, { requestId, waitSec: QAAP_SECRET_WAIT_MAX_SEC + 1 }, { requestId, waitSec: 'soon' }, {}]) {
                const reply = await post(WAIT, body, mcp.token);
                expect(reply.status, JSON.stringify(body)).to.equal(400);
                expect(reply.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES['invalid-request'], code: 'invalid-request' });
            }
        });
    });

    describe('request', () => {
        it('parks the request, returns one ref once the user submits, and never returns the value', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const pending = post(REQUEST, { label: 'Sudo', reason: 'The install needs root', timeoutSec: 60 }, mcp.token);
            const id = await waitForCard();
            expect(secrets.submit('alice', 't1', id, { values: { value: 's3cret-value' } })).to.deep.equal({ ok: true });

            const reply = await pending;
            expect(reply.status).to.equal(200);
            expect(reply.body.status).to.equal('provided');
            expect(reply.body.secretRef).to.match(/^qsr_[0-9a-f]{32}$/);
            expect(reply.body.secretRefs).to.equal(undefined);
            expect(reply.body.usage).to.equal(QAAP_SECRET_USAGE_HINT);
            expect(reply.text).to.not.include('s3cret-value');
            expect(reply.cacheControl).to.equal('no-store');
        });

        it('returns secretRefs by field name for a multi-field request', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const pending = post(REQUEST, {
                label: 'Login',
                reason: 'The portal needs credentials',
                fields: [{ name: 'email', label: 'Email', secret: false }, { name: 'password', label: 'Password' }],
            }, mcp.token);
            const id = await waitForCard();
            secrets.submit('alice', 't1', id, { values: { email: 'a@b.c', password: 'pw-value' } });
            const reply = await pending;
            expect(reply.status).to.equal(200);
            expect(reply.body.secretRef).to.equal(undefined);
            const refs = reply.body.secretRefs as Record<string, string>;
            expect(Object.keys(refs).sort()).to.deep.equal(['email', 'password']);
            expect(reply.text).to.not.include('pw-value');
        });

        it('answers the parser message for an invalid request, without parking anything', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const reply = await post(REQUEST, { label: '', reason: 'install' }, mcp.token);
            expect(reply.status).to.equal(400);
            expect(reply.body.code).to.equal('invalid-request');
            expect(reply.body.error).to.be.a('string');
            expect(secrets.listPending('t1')).to.have.length(0);
        });

        it('answers 409 when the user cancels the card', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const pending = post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token);
            const id = await waitForCard();
            expect(secrets.cancel('alice', 't1', id)).to.equal(true);
            const reply = await pending;
            expect(reply.status).to.equal(409);
            expect(reply.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES.cancelled, code: 'cancelled' });
        });
    });

    describe('consume', () => {
        it('hands the values over once with the consume token, and a reused ref answers 410', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
            const pending = post(REQUEST, { label: 'Sudo', reason: 'install' }, mcp.token);
            secrets.submit('alice', 't1', await waitForCard(), { values: { value: 'once-only' } });
            const { secretRef } = (await pending).body as { secretRef: string };

            const first = await post(CONSUME, { refs: [secretRef] }, consume.token);
            expect(first.status).to.equal(200);
            expect(first.body).to.deep.equal({ values: { [secretRef]: 'once-only' } });
            expect(first.cacheControl).to.equal('no-store');

            const second = await post(CONSUME, { refs: [secretRef] }, consume.token);
            expect(second.status).to.equal(410);
            expect(second.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES['used-or-expired'], code: 'used-or-expired' });
        });

        it('answers 400 for malformed refs', async () => {
            const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
            const reply = await post(CONSUME, { refs: ['not-a-ref'] }, consume.token);
            expect(reply.status).to.equal(400);
            expect(reply.body.code).to.equal('invalid-request');
        });
    });

    describe('malformed bodies', () => {
        it('answers 400 silently and prints nothing, even when the body holds a value', async () => {
            const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            const captured: unknown[][] = [];
            const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
            console.log = (...args: unknown[]) => { captured.push(args); };
            console.info = (...args: unknown[]) => { captured.push(args); };
            console.warn = (...args: unknown[]) => { captured.push(args); };
            console.error = (...args: unknown[]) => { captured.push(args); };
            console.debug = (...args: unknown[]) => { captured.push(args); };
            try {
                const reply = await send(REQUEST, '{"label":"Sudo","reason":"install","values":{"value":"s3cret-leak"', mcp.token);
                expect(reply.status).to.equal(400);
                expect(reply.body).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES['invalid-request'], code: 'invalid-request' });
                expect(reply.text).to.not.include('s3cret-leak');
                expect(reply.cacheControl).to.equal('no-store');
                const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
                const broken = await send(CONSUME, '{"refs":["s3cret-leak"', consume.token);
                expect(broken.status).to.equal(400);
            } finally {
                Object.assign(console, originals);
            }
            expect(captured).to.deep.equal([]);
        });

        it('answers 400 behind a global body parser that runs first, and logs nothing', async () => {
            const fakeValue = 'fake-secret-s1';
            const otherTokens = new QaapToolGateTokenService();
            const otherSecrets = new QaapAgentSecretService();
            const endpoint = new QaapAgentSecretEndpoint();
            Object.assign(endpoint, {
                tokens: otherTokens,
                secrets: otherSecrets,
                store: {
                    taskToConversation,
                    findTaskById: (id: string) => tasks.get(id),
                    setSecretRequestPendingProvider: (): void => undefined,
                    noteSecretRequestPending: (): void => undefined,
                },
                env: () => ({}),
            });
            const app = express();
            // Another contribution's global parser, mounted before the endpoint: its error skips the route-level handlers.
            app.use(express.json());
            endpoint.configure(app);
            endpoint.onStart();
            const localServer = http.createServer(app);
            await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', resolve));
            const localUrl = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}`;
            const mcp = otherTokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
            otherTokens.issueAgentSecretConsume('t1', 'alice', '/repo');

            const captured: unknown[][] = [];
            const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
            const capture = (...args: unknown[]): void => { captured.push(args); };
            console.log = capture;
            console.info = capture;
            console.warn = capture;
            console.error = capture;
            console.debug = capture;
            try {
                const res = await fetch(`${localUrl}${REQUEST}`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: mcp.token },
                    body: `{"label":"Sudo","reason":"install","values":{"value":"${fakeValue}"`,
                });
                const text = await res.text();
                expect(res.status).to.equal(400);
                expect(res.headers.get('cache-control')).to.equal('no-store');
                expect(JSON.parse(text)).to.deep.equal({ error: QAAP_SECRET_ERROR_MESSAGES['invalid-request'], code: 'invalid-request' });
                expect(text).to.not.include(fakeValue);
            } finally {
                Object.assign(console, originals);
                localServer.closeAllConnections();
                await new Promise(resolve => localServer.close(resolve));
                otherSecrets.releaseTask('t1');
            }
            expect(captured).to.deep.equal([]);
        });
    });
});
