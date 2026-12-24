// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { QAAP_AGENT_THREADS_API_PATH, QAAP_AGENT_THREADS_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { resolveQaiqControlRequestAutoDecision } from '../common/qaap-qaiq-control-auto-response';
import { buildQaapAgentMcpGuidance, QAAP_AGENT_THREADS_GUIDANCE } from './qaap-agent-delegation-launch';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentThreadsEndpoint } from './qaap-agent-threads-endpoint';
import { QaapAgentThreadsError } from './qaap-agent-threads-service';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

class TestEndpoint extends QaapAgentThreadsEndpoint {
    envValues: NodeJS.ProcessEnv = { QAAP_AGENT_DELEGATION: '1' };
    protected override env(): NodeJS.ProcessEnv {
        return this.envValues;
    }
}

describe('QaapAgentThreadsEndpoint & wiring', () => {

    let tokens: QaapToolGateTokenService;
    let endpoint: TestEndpoint;
    let task: { startedByPerson?: boolean; readOnlyWorkspace?: boolean } | undefined;
    let calls: unknown[];
    let failure: Error | undefined;

    beforeEach(() => {
        tokens = new QaapToolGateTokenService();
        endpoint = new TestEndpoint();
        task = { startedByPerson: true };
        calls = [];
        failure = undefined;
        const run = (operation: string) => async (caller: unknown, request: unknown): Promise<object> => {
            calls.push([operation, caller, request]);
            if (failure) {
                throw failure;
            }
            return { ok: operation };
        };
        Object.assign(endpoint, {
            tokens,
            threads: { projects: run('projects'), start: run('start'), list: run('list'), read: run('read'), send: run('send') },
            store: { taskToConversation: new Map([['t1', { conversationId: 'chat', userMessageId: 'm' }]]), findTaskById: () => task },
        });
    });

    const call = async (operation: keyof typeof QAAP_AGENT_THREADS_ROUTES, token: string | undefined, body: unknown): Promise<{ status: number; body: { code?: string } }> => {
        const routes = new Map<string, (req: Request, res: Response) => void>();
        endpoint.configure({ post: (route: string, ...handlers: Array<(req: Request, res: Response) => void>) => routes.set(route, handlers[handlers.length - 1]) } as unknown as Application);
        return new Promise(resolve => {
            let status = 200;
            const res = { on: () => undefined, status(code: number) { status = code; return res; }, json(value: object) { resolve({ status, body: value }); return res; } };
            routes.get(`${QAAP_AGENT_THREADS_API_PATH}${QAAP_AGENT_THREADS_ROUTES[operation]}`)!(
                { body, header: (name: string) => name.toLowerCase() === QAAP_AGENT_DELEGATION_TOKEN_HEADER ? token : undefined } as unknown as Request, res as unknown as Response);
        });
    };
    const token = (scopes: Parameters<QaapToolGateTokenService['issueAgentMcp']>[3] = ['threads'], id = 't1'): string =>
        tokens.issueAgentMcp(id, 'ana', '/p/web', scopes)!.token;

    it('takes the caller from the token, never from the request', async () => {
        expect((await call('start', token(), { prompt: ' Fix ', project: 'api' })).status).to.equal(200);
        expect(calls).to.deep.equal([['start', { conversationId: 'chat', ownerLogin: 'ana', taskId: 't1' }, { prompt: 'Fix', project: 'api' }]]);
        expect((await call('start', token(), { prompt: 'x', conversationId: 'other' })).status).to.equal(400);
        expect((await call('start', token(), { prompt: 'x', cwd: '/etc' })).status).to.equal(400);
    });

    it('refuses a missing token, another scope, another tenant, a turn nobody started and a read-only one', async () => {
        expect((await call('list', undefined, {})).status).to.equal(401);
        expect((await call('list', token(['delegate', 'preview']), {})).status).to.equal(403);
        expect((await call('list', token(['threads'], 'unknown'), {})).status).to.equal(403);
        const valid = token();
        for (const other of [undefined, {}, { startedByPerson: false }, { startedByPerson: true, readOnlyWorkspace: true }]) {
            task = other;
            expect((await call('list', valid, {})).status, JSON.stringify(other)).to.equal(403);
        }
        task = { startedByPerson: true };
        endpoint.envValues = { QAAP_AGENT_DELEGATION: '0' };
        expect((await call('list', valid, {})).body.code).to.equal('disabled');
        expect(calls).to.deep.equal([]);
    });

    it('checks each request before it runs', async () => {
        const valid = token();
        for (const [operation, body] of [
            ['start', {}], ['start', { prompt: '  ' }], ['start', { prompt: 'x'.repeat(32_001) }], ['start', { prompt: 'x', agent: 'a b' }],
            ['read', {}], ['read', { threadId: '../x' }], ['read', { threadId: 'a', messages: 21 }], ['send', { threadId: 'a' }], ['list', { openedHere: 'yes' }], ['list', []],
        ] as const) {
            expect((await call(operation, valid, body)).status, `${operation} ${JSON.stringify(body).slice(0, 60)}`).to.equal(400);
        }
        expect(calls).to.deep.equal([]);
        expect((await call('projects', valid, undefined)).status).to.equal(200);
    });

    it('answers the reason of a refusal, and nothing about an unexpected failure', async () => {
        failure = new QaapAgentThreadsError('refused', 'The user did not allow it.');
        expect(await call('send', token(), { threadId: 'a', message: 'x' })).to.deep.equal({ status: 403, body: { code: 'refused', error: 'The user did not allow it.' } });
        failure = new Error('secret path /home/ana');
        expect(await call('send', token(), { threadId: 'a', message: 'x' })).to.deep.equal({ status: 500, body: { code: 'internal', error: 'The request failed.' } });
    });

    describe('grant', () => {
        const saved = process.env.QAAP_AGENT_DELEGATION;
        beforeEach(() => { process.env.QAAP_AGENT_DELEGATION = '1'; });
        afterEach(() => {
            if (saved === undefined) {
                delete process.env.QAAP_AGENT_DELEGATION;
            } else {
                process.env.QAAP_AGENT_DELEGATION = saved;
            }
        });

        it('goes only to a writable turn a person started, while the server and the owner allow it', () => {
            let ownerAllows = true;
            const runner = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
            Object.assign(runner, {
                helperApiUrl: 'http://127.0.0.1:4873/qaap/api/agent-tasks',
                toolGateTokens: tokens,
                tenantSpawn: { agentSandboxFor: () => undefined },
                ownerAllowsAgentHelpers: () => ownerAllows,
            });
            const granted = (extra: Partial<QaapAgentTask>): boolean => {
                const id = `task-${Math.random().toString(36).slice(2)}`;
                const wiring = runner.applyAgentDelegationEnv({}, { id, cwd: '/w', ownerLogin: 'ana', agentId: 'claude', command: 'claude -p', ...extra } as QaapAgentTask);
                const authorized = tokens.authorize(wiring?.token, 'threads').ok;
                expect(wiring?.toolsets?.includes('threads') === true).to.equal(authorized);
                return authorized;
            };
            expect(granted({ startedByPerson: true })).to.equal(true);
            expect(granted({})).to.equal(false);
            expect(granted({ startedByPerson: true, delegationRole: 'child' })).to.equal(false);
            expect(granted({ startedByPerson: true, readOnlyWorkspace: true })).to.equal(false);
            ownerAllows = false;
            expect(granted({ startedByPerson: true })).to.equal(false);
            ownerAllows = true;
            process.env.QAAP_AGENT_DELEGATION = '0';
            expect(granted({ startedByPerson: true })).to.equal(false);
            expect(buildQaapAgentMcpGuidance(['threads'])).to.equal(QAAP_AGENT_THREADS_GUIDANCE);
        });
    });

    it('auto-allows threads tools for the task server only and denies read-only or foreign server calls', async () => {
        const SERVER = 'qaaq_0123456789abcdef';
        const gate = new QaapToolGateService();
        const baseEnv = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't1',
            owner: 'alice',
            workspace: '/w',
            autoApprove: false,
            readOnlyWorkspace: false,
            askTtlSec: 0,
            delegationServer: SERVER,
            ask: async () => 'reject',
            ...extra,
        });
        const call = (rawToolName: string) => ({
            harness: 'codex' as const,
            agentId: 'codex',
            toolKind: 'other' as const,
            rawToolName,
            input: {},
            cwd: '/w',
        });

        expect((await gate.evaluate(call(`mcp__${SERVER}__qaaq_thread_start`), baseEnv())).kind).to.equal('allow');
        expect((await gate.evaluate(call(`mcp__${SERVER}__qaaq_thread_start`), baseEnv({ readOnlyWorkspace: true }))).kind).to.equal('deny');
        expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__qaaq_thread_start'), baseEnv())).kind).to.equal('deny');
        expect(resolveQaiqControlRequestAutoDecision('claude -p', false, {
            requestId: 'r1',
            toolName: `mcp__${SERVER}__qaaq_thread_start`,
            toolInput: {},
        }, { delegationServer: SERVER }).action).to.equal('allow');
    });
});
