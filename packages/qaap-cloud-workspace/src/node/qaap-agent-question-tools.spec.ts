// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * `ask_user_question` (toolset `question`): interactive multiple-choice questions mid-turn for all non-Claude
 * MCP-capable harnesses. Covers the protocol drift guard, MCP shim listing/routing/heartbeat/dismiss/timeout,
 * `QaapToolGateAskBroker` question lifecycle and limits, `QaapAgentQuestionEndpoint` auth/attendance/disconnect,
 * `QaapAgentApprovalStore.answer` routing, Tool Gate & ACP bridge auto-allow, prompt policy, plan hot-list,
 * Antigravity allowlist, Pi/Codex timeout, guidance, and token scope.
 */

import { expect } from 'chai';
import { EventEmitter } from 'events';
import * as path from 'path';
import { pathToFileURL } from 'url';
import * as questionProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-question-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { buildAgentDirectExecutionPromptBlock } from '../common/qaap-agent-subagent-policy';
import { resolveQaapAgentHotToolsets } from '../common/qaap-agent-tool-plan';
import {
    QAAP_AGENT_QUESTION_MAX_PER_TURN,
    QAAP_AGENT_QUESTION_TOOL_NAME,
} from '../common/qaap-agent-question';
import { buildControlRequestApproval } from '../common/qaap-agent-approval';
import {
    QAAP_AGENT_QUESTION_GUIDANCE,
    buildQaapDelegationPiConfig,
    buildQaapAgentMcpGuidance,
    qaapAgyAllowedToolNames,
} from './qaap-agent-delegation-launch';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';
import { QaapAgentQuestionEndpoint } from './qaap-agent-question-endpoint';
import { QAAP_CODEX_DELEGATION_TOOL_TIMEOUT_SEC } from './qaap-codex-gate-overlay';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { importQaapDelegateShim } from './test/qaap-delegate-mcp-client';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SERVER = 'qaaq_0123456789abcdef';

const SAMPLE_QUESTIONS = {
    questions: [{
        header: 'Deploy',
        question: 'Apply the migration now?',
        multiSelect: false,
        options: [
            { label: 'Yes (Recommended)', description: 'Run migrations right away' },
            { label: 'Only commit', description: 'Skip applying now' },
        ],
    }],
};

async function shimServer(
    toolsets: string,
    fetchImpl: (url: string, init?: any) => Promise<any>,
    extraEnv: Record<string, string> = {},
): Promise<{ request: (method: string, params?: unknown) => Promise<any>; written: any[] }> {
    const shim: any = await importQaapDelegateShim();
    const written: any[] = [];
    const srv = shim.createQaapDelegateServer({
        env: {
            QAAP_AGENT_MCP_TOOLSETS: toolsets,
            QAAP_DELEGATION_URL: 'http://127.0.0.1:9999',
            QAAP_DELEGATION_TOKEN: 'tok-question',
            ...extraEnv,
        },
        fetchImpl,
        write: (msg: any) => written.push(msg),
        log: () => undefined,
    });
    let id = 0;
    return {
        written,
        request: async (method, params) => srv.handleMessage({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }),
    };
}

function jsonResponse(status: number, body: unknown): any {
    const text = JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, statusText: String(status), text: async () => text };
}

describe('ask_user_question (agent interactive question tools)', () => {

    describe('shim and protocol drift guard', () => {
        it('lists ask_user_question only when the question toolset is granted, with a strict schema', async () => {
            const granted = await shimServer('question', async () => jsonResponse(200, { ok: true, answers: {} }));
            const listed = (await granted.request('tools/list')).result.tools;
            expect(listed.map((tool: { name: string }) => tool.name)).to.deep.equal(['ask_user_question']);
            const schema = listed[0].inputSchema;
            expect(schema.required).to.deep.equal(['questions']);
            expect(schema.additionalProperties).to.equal(false);
            expect(schema.properties.questions.minItems).to.equal(1);
            expect(schema.properties.questions.maxItems).to.equal(4);

            const notGranted = await shimServer('delegate', async () => jsonResponse(200, {}));
            const others = (await notGranted.request('tools/list')).result.tools;
            expect(others.map((tool: { name: string }) => tool.name)).to.not.include('ask_user_question');
        });

        it('forwards ask_user_question to the backend route, returns JSON answers, and emits progress heartbeats', async () => {
            const seen: Array<{ url: string; token: string | undefined; body: unknown }> = [];
            const s = await shimServer('question', async (url, init) => {
                seen.push({ url, token: init?.headers?.[QAAP_AGENT_DELEGATION_TOKEN_HEADER], body: JSON.parse(init?.body ?? '{}') });
                await new Promise(resolve => setTimeout(resolve, 65));
                return jsonResponse(200, { ok: true, answers: { 'Apply the migration now?': 'Only commit' } });
            }, { QAAP_DELEGATION_HEARTBEAT_MS: '25' });

            const reply = await s.request('tools/call', {
                name: 'ask_user_question',
                arguments: SAMPLE_QUESTIONS,
                _meta: { progressToken: 'q-1' },
            });
            expect(seen).to.have.length(1);
            expect(seen[0].url).to.equal('http://127.0.0.1:9999/qaap/api/agent-question/ask');
            expect(seen[0].token).to.equal('tok-question');
            expect(seen[0].body).to.deep.equal(SAMPLE_QUESTIONS);
            expect(reply.result.isError).to.equal(undefined);
            expect(JSON.parse(reply.result.content[0].text)).to.deep.equal({
                answers: { 'Apply the migration now?': 'Only commit' },
            });
            expect(s.written.some(msg => msg.method === 'notifications/progress' && msg.params?.progressToken === 'q-1')).to.equal(true);
        });

        it('turns a dismissed or timed-out answer into a toolError with the guidance message', async () => {
            const s = await shimServer('question', async () => jsonResponse(200, {
                ok: false,
                dismissed: true,
                message: 'The user dismissed the question without answering.',
            }));
            const reply = await s.request('tools/call', { name: 'ask_user_question', arguments: SAMPLE_QUESTIONS });
            expect(reply.result.isError).to.equal(true);
            expect(reply.result.content[0].text).to.include('dismissed');
        });

        it('refuses ask_user_question when the question toolset is not granted', async () => {
            const s = await shimServer('delegate', async () => jsonResponse(200, {}));
            const reply = await s.request('tools/call', { name: 'ask_user_question', arguments: SAMPLE_QUESTIONS });
            expect(reply.error?.code).to.equal(-32602);
        });

        it('duplicated question constants match the shared protocol', async () => {
            const shim: any = await importQaapDelegateShim();
            expect(shim.QUESTION_TOOLSET).to.equal(questionProtocol.QAAP_AGENT_QUESTION_TOOLSET);
            expect(shim.QUESTION_TOOL_NAME).to.equal(questionProtocol.QAAP_AGENT_QUESTION_MCP_TOOL_NAME);
            expect(shim.QUESTION_API_PATH).to.equal(questionProtocol.QAAP_AGENT_QUESTION_API_PATH);
            expect(shim.QUESTION_ROUTES).to.deep.equal(questionProtocol.QAAP_AGENT_QUESTION_ROUTES);
            expect(shim.QUESTION_TTL_SEC).to.equal(questionProtocol.QAAP_AGENT_QUESTION_TTL_SEC);
            expect(shim.readToolsets({ QAAP_AGENT_MCP_TOOLSETS: 'question' }).has(questionProtocol.QAAP_AGENT_QUESTION_TOOLSET)).to.equal(true);
        });
    });

    describe('QaapToolGateAskBroker question lifecycle', () => {
        it('parks a question card, rejects bare approve, validates answers against server input, and resolves', async () => {
            const broker = new QaapToolGateAskBroker();
            const pendingPromise = broker.askQuestion('t1', SAMPLE_QUESTIONS, 60_000);
            const listed = broker.list('t1');
            expect(listed).to.have.length(1);
            expect(listed[0].toolName).to.equal(QAAP_AGENT_QUESTION_TOOL_NAME);
            const toolUseId = listed[0].toolUseId!;
            expect(broker.hasPendingQuestion('t1', toolUseId)).to.equal(true);

            // Card formatting produces kind: 'question' with parsed options.
            const card = buildControlRequestApproval(
                { id: 'c1', cwd: '/w', title: 'Chat', agentId: 'codex', messages: [], createdAt: 0, updatedAt: 0, status: 'streaming' } as any,
                't1',
                listed[0],
            );
            expect(card.kind).to.equal('question');
            expect(card.questions).to.have.length(1);
            expect(card.questions![0].options.map(o => o.label)).to.deep.equal(['Yes (Recommended)', 'Only commit']);

            // Bare approve never answers a question.
            expect(broker.respond('t1', 'approve', toolUseId)).to.equal(false);
            expect(broker.count('t1')).to.equal(1);

            // Invalid answer keeps the question pending.
            expect(broker.answerQuestion('t1', toolUseId, [{ selected: ['Not an option'] }]).ok).to.equal(false);
            expect(broker.count('t1')).to.equal(1);

            // Valid answer settles and clears pending.
            expect(broker.answerQuestion('t1', toolUseId, [{ selected: ['Only commit'] }])).to.deep.equal({ ok: true });
            expect(broker.count('t1')).to.equal(0);
            expect(await pendingPromise).to.deep.equal({
                ok: true,
                answers: { 'Apply the migration now?': 'Only commit' },
            });
            // Answering a second time reports expired.
            expect(broker.answerQuestion('t1', toolUseId, [{ selected: ['Only commit'] }])).to.deep.include({ ok: false, expired: true });
        });

        it('dismisses via respond(reject) and enforces 1 open + max per turn', async () => {
            const broker = new QaapToolGateAskBroker();
            const first = broker.askQuestion('t1', SAMPLE_QUESTIONS, 60_000);
            // Second concurrent question is rejected immediately.
            const concurrent = await broker.askQuestion('t1', SAMPLE_QUESTIONS, 60_000);
            expect(concurrent).to.deep.include({ ok: false, reason: 'already-pending' });

            const toolUseId = broker.list('t1')[0].toolUseId!;
            expect(broker.respond('t1', 'reject', toolUseId)).to.equal(true);
            expect(await first).to.deep.include({ ok: false, reason: 'dismissed' });

            // Reach QAAP_AGENT_QUESTION_MAX_PER_TURN (5 total, 1 already asked).
            for (let i = 1; i < QAAP_AGENT_QUESTION_MAX_PER_TURN; i++) {
                const p = broker.askQuestion('t1', SAMPLE_QUESTIONS, 60_000);
                broker.answerQuestion('t1', broker.list('t1')[0].toolUseId!, [{ selected: ['Only commit'] }]);
                expect((await p).ok).to.equal(true);
            }
            const capped = await broker.askQuestion('t1', SAMPLE_QUESTIONS, 60_000);
            expect(capped).to.deep.include({ ok: false, reason: 'limit-reached' });
            broker.cancelTask('t1');
        });

        it('resolves with ttl when unanswered and cancelled when aborted', async () => {
            const broker = new QaapToolGateAskBroker();
            const timedOut = await broker.askQuestion('t1', SAMPLE_QUESTIONS, 20);
            expect(timedOut).to.deep.include({ ok: false, reason: 'ttl' });
            expect(broker.count('t1')).to.equal(0);

            const ac = new AbortController();
            const abortedPromise = broker.askQuestion('t1', SAMPLE_QUESTIONS, 60_000, ac.signal);
            ac.abort();
            expect(await abortedPromise).to.deep.include({ ok: false, reason: 'cancelled' });
            expect(broker.count('t1')).to.equal(0);
        });
    });

    describe('QaapAgentQuestionEndpoint and QaapAgentApprovalStore routing', () => {
        function createEndpoint(task: Record<string, unknown> | undefined): {
            endpoint: QaapAgentQuestionEndpoint;
            tokens: QaapToolGateTokenService;
            asks: QaapToolGateAskBroker;
            invoke: (token: string | undefined, body: unknown, closeBeforeSettle?: boolean) => Promise<{ status: number; body: any }>;
        } {
            const tokens = new QaapToolGateTokenService();
            const asks = new QaapToolGateAskBroker();
            const endpoint = new QaapAgentQuestionEndpoint();
            const store = {
                taskToConversation: new Map(task ? [[String(task.id), { conversationId: 'c1' }]] : []),
                findTaskById: (id: string) => (task && task.id === id ? task : undefined),
            };
            Object.assign(endpoint, { tokens, store, asks });
            const invoke = async (token: string | undefined, body: unknown, closeBeforeSettle = false): Promise<{ status: number; body: any }> => {
                let status = 200;
                let responseBody: any;
                const res = Object.assign(new EventEmitter(), {
                    headersSent: false,
                    writableEnded: false,
                    writableFinished: false,
                    destroyed: false,
                    setHeader: () => undefined,
                    set: () => res,
                    status: (code: number) => { status = code; return res; },
                    json: (payload: unknown) => { responseBody = payload; res.headersSent = true; res.writableEnded = true; res.writableFinished = true; return res; },
                });
                const req = {
                    header: (name: string) => (name.toLowerCase() === QAAP_AGENT_DELEGATION_TOKEN_HEADER ? token : undefined),
                    body,
                };
                const run = (endpoint as any).handleAsk(req, res);
                if (closeBeforeSettle) {
                    await new Promise(resolve => setImmediate(resolve));
                    res.emit('close');
                }
                await run;
                return { status, body: responseBody };
            };
            return { endpoint, tokens, asks, invoke };
        }

        it('rejects missing token, wrong scope, unattended tasks, and delegated children', async () => {
            const attendedTask = { id: 't1', state: 'running', startedByPerson: true, delegationRole: 'parent' };
            const { tokens, invoke } = createEndpoint(attendedTask);

            expect((await invoke(undefined, SAMPLE_QUESTIONS)).status).to.equal(401);

            const wrongScope = tokens.issueAgentMcp('t1', 'alice', '/w', ['visual'])!;
            expect((await invoke(wrongScope.token, SAMPLE_QUESTIONS)).status).to.equal(403);

            const unattended = createEndpoint({ id: 't2', state: 'running', startedByPerson: false });
            const unattendedTok = unattended.tokens.issueAgentMcp('t2', 'alice', '/w', ['question'])!;
            expect((await unattended.invoke(unattendedTok.token, SAMPLE_QUESTIONS)).status).to.equal(403);

            const child = createEndpoint({ id: 't3', state: 'running', startedByPerson: true, delegationRole: 'child' });
            const childTok = child.tokens.issueAgentMcp('t3', 'alice', '/w', ['question'])!;
            expect((await child.invoke(childTok.token, SAMPLE_QUESTIONS)).status).to.equal(403);
        });

        it('routes ApprovalStore.answer to QaapToolGateAskBroker and resolves the waiting HTTP request', async () => {
            const task = { id: 't1', state: 'running', startedByPerson: true, delegationRole: 'parent' };
            const { tokens, asks, invoke } = createEndpoint(task);
            const issued = tokens.issueAgentMcp('t1', 'alice', '/w', ['question'])!;

            const approvalStore = new QaapAgentApprovalStore();
            let runnerCalled = false;
            Object.assign(approvalStore, {
                auth: { ownsWorkspacePath: () => true },
                conversationStore: {
                    get: (id: string) => (id === 'c1' ? { id: 'c1', cwd: '/w' } : undefined),
                    getActiveTaskIdForConversation: () => 't1',
                },
                taskRunner: {
                    detail: async () => task,
                    respondToAgentQuestion: () => { runnerCalled = true; return { ok: false, expired: true, error: 'wrong path' }; },
                },
                gateAsks: asks,
            });

            const pendingHttp = invoke(issued.token, SAMPLE_QUESTIONS);
            await new Promise(resolve => setImmediate(resolve));
            expect(asks.list('t1')).to.have.length(1);
            const toolUseId = asks.list('t1')[0].toolUseId!;

            const answerRes = await approvalStore.answer({} as any, `c1:tool:${toolUseId}`, [{ selected: ['Yes (Recommended)'] }]);
            expect(answerRes).to.deep.equal({ ok: true });
            expect(runnerCalled).to.equal(false);

            const httpRes = await pendingHttp;
            expect(httpRes.status).to.equal(200);
            expect(httpRes.body).to.deep.equal({
                ok: true,
                answers: { 'Apply the migration now?': 'Yes (Recommended)' },
            });
        });

        it('cancels the pending card immediately when the HTTP caller disconnects', async () => {
            const task = { id: 't1', state: 'running', startedByPerson: true, delegationRole: 'parent' };
            const { tokens, asks, invoke } = createEndpoint(task);
            const issued = tokens.issueAgentMcp('t1', 'alice', '/w', ['question'])!;
            await invoke(issued.token, SAMPLE_QUESTIONS, true);
            expect(asks.count('t1')).to.equal(0);
        });
    });

    describe('tool gate, ACP bridge, prompt policy, plan, guidance and timeouts', () => {
        const gate = new QaapToolGateService();
        const env = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't', owner: 'alice', workspace: '/w', autoApprove: false, readOnlyWorkspace: false, askTtlSec: 0,
            delegationServer: SERVER, ask: async () => 'reject', ...extra,
        } as unknown as QaapToolGateEvaluationEnv);
        const call = (rawToolName: string): Parameters<QaapToolGateService['evaluate']>[0] =>
            ({ agentId: 'codex', toolKind: 'mcp', rawToolName, input: SAMPLE_QUESTIONS, cwd: '/w' }) as Parameters<QaapToolGateService['evaluate']>[0];

        it('auto-allows the task\'s own ask_user_question in writable and plan/read-only turns, and denies other servers', async () => {
            for (const name of [`mcp__${SERVER}__ask_user_question`, `${SERVER}_ask_user_question`, `${SERVER}-ask_user_question`, `${SERVER}/ask_user_question`]) {
                expect((await gate.evaluate(call(name), env())).kind, name).to.equal('allow');
                expect((await gate.evaluate(call(name), env({ readOnlyWorkspace: true }))).kind, `${name} ro`).to.equal('allow');
                expect((await gate.evaluate(call(name), env({ strictReadOnly: true } as Partial<QaapToolGateEvaluationEnv>))).kind, `${name} strict`).to.equal('deny');
            }
            expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__ask_user_question'), env())).kind).to.equal('deny');
        });

        it('recognizes ask_user_question in the ACP bridge for delegation and read-only turns', async () => {
            const bridgePath = path.resolve(__dirname, '../../resources/qaap-acp-bridge.mjs');
            // eslint-disable-next-line no-new-func
            const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
            const bridge: any = await dynamicImport(pathToFileURL(bridgePath).href);
            expect(bridge.isOwnQuestionToolCall('other', [`${SERVER}-ask_user_question`, 'ask_user_question'], [SERVER], SAMPLE_QUESTIONS, '/w')).to.equal(true);
            expect(bridge.isOwnDelegationCall('other', [`${SERVER}-ask_user_question`, 'ask_user_question'], [SERVER], SAMPLE_QUESTIONS, '/w')).to.equal(true);
            expect(bridge.isOwnQuestionToolCall('other', ['qaaq_ffffffffffffffff-ask_user_question'], [SERVER], SAMPLE_QUESTIONS, '/w')).to.equal(false);
            expect(bridge.isOwnQuestionToolCall('other', [`${SERVER}-ask_user_question`], [SERVER], { questions: [], command: 'rm -rf /' }, '/w')).to.equal(false);
        });

        it('keeps the question toolset always hot in on-demand mode and updates prompt/guidance/timeouts', () => {
            const plan = { hot: [] as const, access: 'catalog' as const };
            expect(resolveQaapAgentHotToolsets(['delegate', 'question'], plan)).to.deep.equal(['question']);
            expect(qaapAgyAllowedToolNames(['question'])).to.include('ask_user_question');
            expect(qaapAgyAllowedToolNames(['delegate'])).to.not.include('ask_user_question');
            expect(buildQaapAgentMcpGuidance(['question'])).to.include(QAAP_AGENT_QUESTION_GUIDANCE);
            expect(buildQaapAgentMcpGuidance(['delegate'])).to.not.include('ask_user_question');

            const mcpPolicy = buildAgentDirectExecutionPromptBlock({ agentQuestions: 'mcp' });
            expect(mcpPolicy).to.include('ask_user_question IS available in this turn');
            expect(mcpPolicy).to.not.include('Never call AskUserQuestion');

            expect(QAAP_CODEX_DELEGATION_TOOL_TIMEOUT_SEC).to.be.at.least(questionProtocol.QAAP_AGENT_QUESTION_TTL_SEC);
            const piCfg = JSON.parse(buildQaapDelegationPiConfig(
                { nodeBin: 'node', shimPath: '/shim.mjs', electronRunAsNode: false },
                { mcpServerName: SERVER, url: 'http://127.0.0.1:1', token: 'tok', toolsets: ['question'] },
            ));
            expect(piCfg.config.timeout).to.be.at.least(questionProtocol.QAAP_AGENT_QUESTION_TTL_SEC);

            const tokens = new QaapToolGateTokenService();
            const issued = tokens.issueAgentMcp('task-q', 'alice', '/w', ['question'])!;
            expect(tokens.authorize(issued.token, 'question').ok).to.equal(true);
            expect(tokens.authorize(tokens.issue('task-g', 'alice', '/w'), 'question').ok).to.equal(false);
        });
    });
});
