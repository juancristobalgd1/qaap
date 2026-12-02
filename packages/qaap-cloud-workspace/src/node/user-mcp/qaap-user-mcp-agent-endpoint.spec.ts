// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { QAAP_TENANT_BACKEND_MODE_ENV, QAAP_TENANT_LOGIN_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_USER_MCP_API_PATH,
    QAAP_AGENT_USER_MCP_ROUTES,
    QaapAgentUserMcpCallResponse,
    QaapAgentUserMcpTool,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../../common/qaap-agent-delegation-protocol';
import { QaapToolGateTokenService } from '../qaap-tool-gate-token-service';
import { QaapUserMcpAgentEndpoint } from './qaap-user-mcp-agent-endpoint';
import { QaapUserMcpAgentError, QaapUserMcpAgentService } from './qaap-user-mcp-agent-service';

const TOOLS_URL = `${QAAP_AGENT_USER_MCP_API_PATH}${QAAP_AGENT_USER_MCP_ROUTES.tools}`;
const CALL_URL = `${QAAP_AGENT_USER_MCP_API_PATH}${QAAP_AGENT_USER_MCP_ROUTES.call}`;

class TestEndpoint extends QaapUserMcpAgentEndpoint {
    constructor(readonly testEnv: NodeJS.ProcessEnv) {
        super();
    }
    protected override env(): NodeJS.ProcessEnv {
        return this.testEnv;
    }
}

interface ServiceCall {
    readonly kind: 'list' | 'call';
    readonly taskId: string;
    readonly owner: string;
    readonly name?: string;
    readonly args?: Record<string, unknown>;
    readonly signal?: AbortSignal;
}

describe('QaapUserMcpAgentEndpoint', function (): void {
    this.timeout(10_000);

    let tokens: QaapToolGateTokenService;
    let server: http.Server;
    let base: string;
    let env: NodeJS.ProcessEnv;
    let calls: ServiceCall[];
    let toolList: QaapAgentUserMcpTool[];
    let behaviour: (call: ServiceCall) => Promise<QaapAgentUserMcpCallResponse>;
    let mcpToken: string;

    beforeEach(async () => {
        tokens = new QaapToolGateTokenService();
        calls = [];
        env = {};
        toolList = [{ name: 'u_fo__ask', description: '[User MCP: Fo] ask', inputSchema: { type: 'object' } }];
        behaviour = async () => ({ content: [{ type: 'text', text: 'ok' }] });
        const service = {
            listTools: (taskId: string, owner: string): QaapAgentUserMcpTool[] => {
                calls.push({ kind: 'list', taskId, owner });
                if (taskId === 'no-turn-task') {
                    throw new QaapUserMcpAgentError('no-turn', 'This turn has no user MCP tools.');
                }
                return toolList;
            },
            callTool: async (taskId: string, owner: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<QaapAgentUserMcpCallResponse> => {
                const entry: ServiceCall = { kind: 'call', taskId, owner, name, args, signal };
                calls.push(entry);
                return behaviour(entry);
            },
        } as unknown as QaapUserMcpAgentService;
        const endpoint = new TestEndpoint(env);
        Object.assign(endpoint, { tokens, service });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        mcpToken = tokens.issueAgentMcp('task-1', 'alice', '/w', ['mcp'])!.token;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const get = (url: string, token: string | undefined): Promise<Response> =>
        fetch(`${base}${url}`, { headers: token ? { [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: token } : {} });
    const post = (url: string, token: string | undefined, body: unknown): Promise<Response> => fetch(`${base}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: token } : {}) },
        body: JSON.stringify(body),
    });

    describe('identity', () => {

        it('lists the tools of the token\'s own task, owner taken from the token', async () => {
            const response = await get(TOOLS_URL, mcpToken);
            expect(response.status).to.equal(200);
            expect(response.headers.get('cache-control')).to.equal('no-store');
            expect(await response.json()).to.deep.equal({ tools: toolList });
            expect(calls).to.deep.equal([{ kind: 'list', taskId: 'task-1', owner: 'alice' }]);
        });

        it('answers 401 without a token or with an unknown or revoked one', async () => {
            expect((await get(TOOLS_URL, undefined)).status).to.equal(401);
            expect((await get(TOOLS_URL, 'f'.repeat(64))).status).to.equal(401);
            expect((await post(CALL_URL, undefined, { name: 'u_fo__ask' })).status).to.equal(401);
            tokens.revoke('task-1');
            expect((await get(TOOLS_URL, mcpToken)).status).to.equal(401);
            expect(calls).to.have.length(0);
        });

        it('answers 403 to a token without the mcp scope: the gate, delegation and preview tokens do not open it', async () => {
            const gate = tokens.issue('task-gate', 'alice', '/w');
            const preview = tokens.issueAgentMcp('task-preview', 'alice', '/w', ['preview'])!.token;
            const delegate = tokens.issueAgentMcp('task-delegate', 'alice', '/w', ['delegate'])!.token;
            const bg = tokens.issueAgentBg('task-bg', 'alice', '/w');
            const git = tokens.issueAgentGit('task-git', 'alice', '/w');
            for (const [label, token] of Object.entries({ gate, preview, delegate, bg, git })) {
                const listed = await get(TOOLS_URL, token);
                expect(listed.status, `${label} list`).to.equal(403);
                expect((await listed.json() as { code: string }).code, label).to.equal('forbidden');
                expect((await post(CALL_URL, token, { name: 'u_fo__ask' })).status, `${label} call`).to.equal(403);
            }
            expect(calls).to.have.length(0);
        });

        it('a user MCP token opens none of the other Qaap endpoints\' scopes', () => {
            for (const scope of ['gate', 'delegate', 'preview', 'git', 'bg'] as const) {
                expect(tokens.authorize(mcpToken, scope).ok, scope).to.equal(false);
            }
            expect(tokens.resolve(mcpToken)).to.equal(undefined);
            expect(tokens.authorize(mcpToken, 'mcp').ok).to.equal(true);
        });

        it('on a tenant backend a token of another tenant is a 403 and reaches nothing', async () => {
            Object.assign(env, { [QAAP_TENANT_BACKEND_MODE_ENV]: '1', [QAAP_TENANT_LOGIN_ENV]: 'alice' });
            const bobs = tokens.issueAgentMcp('task-bob', 'bob', '/w', ['mcp'])!.token;
            const list = await get(TOOLS_URL, bobs);
            expect(list.status).to.equal(403);
            expect((await list.json() as { error: string }).error).to.contain('another tenant');
            expect((await post(CALL_URL, bobs, { name: 'u_fo__ask', arguments: {} })).status).to.equal(403);
            expect(calls).to.have.length(0);
            // The tenant's own token works, whatever the case of the login.
            Object.assign(env, { [QAAP_TENANT_LOGIN_ENV]: ' ALICE ' });
            expect((await get(TOOLS_URL, mcpToken)).status).to.equal(200);
        });

        it('a tenant backend that does not know its tenant refuses everything, and an ownerless token is refused there', async () => {
            Object.assign(env, { [QAAP_TENANT_BACKEND_MODE_ENV]: '1' });
            expect((await get(TOOLS_URL, mcpToken)).status).to.equal(403);
            Object.assign(env, { [QAAP_TENANT_LOGIN_ENV]: 'alice' });
            const ownerless = tokens.issueAgentMcp('task-nobody', undefined, '/w', ['mcp'])!.token;
            expect((await get(TOOLS_URL, ownerless)).status).to.equal(403);
        });

        it('a local runtime (no tenant mode) takes an ownerless task as the local login', async () => {
            const local = tokens.issueAgentMcp('task-local', undefined, '/w', ['mcp'])!.token;
            expect((await get(TOOLS_URL, local)).status).to.equal(200);
            expect(calls[0]).to.deep.include({ taskId: 'task-local', owner: '_dev' });
        });

        it('refuses the grant of a one-shot agent call', async () => {
            const oneShot = tokens.issueOneShot('claude', 'alice', '/w');
            expect((await get(TOOLS_URL, oneShot.token)).status).to.equal(403);
            oneShot.release();
        });

        it('answers 404 for a turn without user tools and never leaks the service error text of another kind', async () => {
            const stray = tokens.issueAgentMcp('no-turn-task', 'alice', '/w', ['mcp'])!.token;
            const response = await get(TOOLS_URL, stray);
            expect(response.status).to.equal(404);
            expect((await response.json() as { code: string }).code).to.equal('not-found');
        });
    });

    describe('calls', () => {

        it('passes the task, the owner, the tool name and the arguments to the service and returns its answer', async () => {
            behaviour = async () => ({ isError: true, content: [{ type: 'text', text: 'The user rejected this tool call.' }] });
            const response = await post(CALL_URL, mcpToken, { name: 'u_fo__ask', arguments: { q: 'hi' } });
            expect(response.status).to.equal(200);
            expect(await response.json()).to.deep.equal({ isError: true, content: [{ type: 'text', text: 'The user rejected this tool call.' }] });
            expect(calls[0]).to.deep.include({ kind: 'call', taskId: 'task-1', owner: 'alice', name: 'u_fo__ask' });
            expect(calls[0].args).to.deep.equal({ q: 'hi' });
        });

        it('ignores any owner, task or server the body tries to name', async () => {
            await post(CALL_URL, mcpToken, { name: 'u_fo__ask', arguments: {}, owner: 'bob', taskId: 'task-2', serverId: 'x', userLogin: 'bob' });
            expect(calls[0]).to.deep.include({ taskId: 'task-1', owner: 'alice' });
        });

        it('refuses a malformed name or arguments with 400 before the service sees them', async () => {
            for (const body of [
                {},
                { name: 5 },
                { name: 'preview_start' },
                { name: 'u_fo__ask', arguments: [] },
                { name: 'u_fo__ask', arguments: 'x' },
                { name: 'u_fo__ask', arguments: null },
                { name: `u_fo__${'x'.repeat(80)}` },
                { name: 'u_fo__a b' },
                { name: '../etc/passwd' },
            ]) {
                const response = await post(CALL_URL, mcpToken, body);
                expect(response.status, JSON.stringify(body)).to.equal(400);
            }
            expect(calls).to.have.length(0);
            // No arguments at all is an empty object.
            expect((await post(CALL_URL, mcpToken, { name: 'u_fo__ask' })).status).to.equal(200);
            expect(calls[0].args).to.deep.equal({});
        });

        it('answers a body that is too big or not JSON with a plain 400, never an error page with a stack', async () => {
            const tooBig = await post(CALL_URL, mcpToken, { name: 'u_fo__ask', arguments: { blob: 'x'.repeat(300 * 1024) } });
            expect(tooBig.status).to.equal(400);
            const notJson = await fetch(`${base}${CALL_URL}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: mcpToken },
                body: '{"name": ',
            });
            expect(notJson.status).to.equal(400);
            for (const response of [tooBig, notJson]) {
                const text = await response.text();
                expect(text).to.not.contain(' at ').and.not.contain('node_modules').and.not.contain('SyntaxError');
                expect(JSON.parse(text)).to.deep.equal({ error: 'The request body is not valid.', code: 'invalid-request' });
            }
            expect(calls).to.have.length(0);
        });

        it('a refusal of the service for another owner is a 403', async () => {
            behaviour = async () => { throw new QaapUserMcpAgentError('forbidden', 'This turn belongs to another user.'); };
            expect((await post(CALL_URL, mcpToken, { name: 'u_fo__ask' })).status).to.equal(403);
        });

        it('turns an unexpected failure into a 500 that says nothing', async () => {
            behaviour = async () => { throw new Error('SECRET internal detail https://10.0.0.1/x?token=1'); };
            const response = await post(CALL_URL, mcpToken, { name: 'u_fo__ask' });
            expect(response.status).to.equal(500);
            expect(JSON.stringify(await response.json())).to.not.contain('SECRET').and.not.contain('10.0.0.1');
        });

        it('aborts the service call when the shim hangs up, so a pending approval is withdrawn', async () => {
            let aborted = false;
            let started!: () => void;
            const running = new Promise<void>(resolve => { started = resolve; });
            behaviour = ({ signal }) => new Promise((_resolve, reject) => {
                signal!.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
                started();
            });
            const controller = new AbortController();
            const request = fetch(`${base}${CALL_URL}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: mcpToken },
                body: JSON.stringify({ name: 'u_fo__ask' }),
                signal: controller.signal,
            }).catch(() => undefined);
            await running;
            controller.abort();
            await request;
            const deadline = Date.now() + 3_000;
            while (!aborted && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(aborted).to.equal(true);
        });
    });
});
