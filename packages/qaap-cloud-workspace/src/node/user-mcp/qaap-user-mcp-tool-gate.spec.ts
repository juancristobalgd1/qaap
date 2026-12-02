// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The Tool Gate and the user MCP tools: the gateway endpoint makes the one approval decision, so the gate lets a
 * `u_<alias>__<tool>` call of the task's own server through (source `gateway`) and never raises a second card, while
 * the delegation and preview tools keep their own auto-allow.
 */

import { expect } from 'chai';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from '../qaap-tool-gate-service';
import type { QaapToolGateRequest } from '@theia/qaap-shared-core/lib/common/qaap-tool-gate-protocol';
import { resolveQaiqControlRequestAutoDecision } from '../../common/qaap-qaiq-control-auto-response';

const SERVER = 'qaaq_0123456789abcdef';
const OTHER_SERVER = 'qaaq_ffffffffffffffff';

describe('Tool Gate and user MCP tools', () => {
    const gate = new QaapToolGateService();
    let asked: number;

    const env = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
        taskId: 't',
        owner: 'alice',
        workspace: '/w',
        autoApprove: false,
        readOnlyWorkspace: false,
        askTtlSec: 60,
        delegationServer: SERVER,
        userMcpTools: true,
        ask: async () => {
            asked++;
            return 'reject';
        },
        ...extra,
    } as QaapToolGateEvaluationEnv);
    const call = (rawToolName: string, input: Record<string, unknown> = {}, toolKind: QaapToolGateRequest['toolKind'] = 'mcp'): QaapToolGateRequest =>
        ({ agentId: 'pi', toolKind, rawToolName, input, cwd: '/w' }) as QaapToolGateRequest;

    beforeEach(() => {
        asked = 0;
    });

    it('lets the task\'s own user tools through with source gateway, in every approval mode, without a card', async () => {
        for (const name of [`mcp__${SERVER}__u_fo__ask`, `mcp_${SERVER}_u_fo__ask`, `${SERVER}_u_fo__ask`, `${SERVER}-u_fo__ask`, `${SERVER}/u_fo__ask`]) {
            for (const autoApprove of [false, true, undefined]) {
                const decision = await gate.evaluate(call(name), env({ autoApprove }));
                expect(decision, `${name} ${autoApprove}`).to.deep.equal({ kind: 'allow', source: 'gateway' });
            }
        }
        expect(asked, 'no card: the endpoint is the only decision').to.equal(0);
    });

    it('lets them through in a read-only task too: the endpoint refuses what its server does not mark read-only', async () => {
        const decision = await gate.evaluate(call(`mcp__${SERVER}__u_fo__ask`), env({ readOnlyWorkspace: true }));
        expect(decision).to.deep.equal({ kind: 'allow', source: 'gateway' });
        expect(asked).to.equal(0);
    });

    it('does not apply to another server, a turn without the mcp scope, or a task without its server', async () => {
        expect((await gate.evaluate(call(`mcp__${OTHER_SERVER}__u_fo__ask`), env())).kind).to.equal('deny');
        expect((await gate.evaluate(call(`mcp__${SERVER}__u_fo__ask`), env({ userMcpTools: undefined }))).kind).to.equal('deny');
        expect((await gate.evaluate(call(`mcp__${SERVER}__u_fo__ask`), env({ delegationServer: undefined }))).kind).to.equal('deny');
        // A name that merely looks alike: not the task's server, a different tool of it, a malformed tool name.
        for (const name of [`mcp__${SERVER}__preview_nope`, `mcp__${SERVER}__u_fo_ask`, `mcp__${SERVER}__u_toolongalias__x`, 'u_fo__ask', 'mcp__other__u_fo__ask']) {
            expect((await gate.evaluate(call(name), env({ autoApprove: false }))).kind, name).to.equal('deny');
        }
    });

    it('a user MCP name never lends its auto-allow to a shell, edit or write call', async () => {
        const shell = await gate.evaluate(call('Bash', { command: 'make build' }, 'shell'), env({ autoApprove: false }));
        expect(shell.kind).to.equal('deny');
        expect(asked).to.equal(1);
    });

    it('a hook deny or ask still wins over the gateway allow', async () => {
        const denied = await gate.evaluate(call(`mcp__${SERVER}__u_fo__ask`), env({ hooks: async () => ({ decision: 'deny', reason: 'no' }) }));
        expect(denied.kind).to.equal('deny');
        expect((denied as { source: string }).source).to.equal('hook');
        const hookAsk = await gate.evaluate(call(`mcp__${SERVER}__u_fo__ask`), env({ hooks: async () => ({ decision: 'ask' }), ask: async () => { asked++; return 'approve'; } }));
        expect(asked).to.equal(1);
        expect(hookAsk).to.deep.include({ kind: 'allow', source: 'user' });
    });

    it('keeps the delegation and preview tools auto-allowed exactly as before, with or without the user toolset', async () => {
        for (const userMcpTools of [true, undefined]) {
            for (const name of [`mcp__${SERVER}__preview_start`, `mcp__${SERVER}__preview_status`, `${SERVER}_preview_snapshot`]) {
                const decision = await gate.evaluate(call(name), env({ userMcpTools }));
                expect(decision, name).to.deep.equal({ kind: 'allow', source: 'policy' });
            }
            for (const name of [`mcp__${SERVER}__qaaq_delegate`, `mcp__${SERVER}__qaaq_task_wait`, `mcp__${SERVER}__qaaq_list_agents`]) {
                const decision = await gate.evaluate(call(name), env({ userMcpTools, autoApprove: true }));
                expect(decision, name).to.deep.equal({ kind: 'allow', source: 'policy' });
            }
        }
        expect(asked).to.equal(0);
    });

    it('the QAIQ stdio path agrees: the same names pass without a second card, and only with the flag', () => {
        const decide = (toolName: string, options: Record<string, unknown>): string =>
            resolveQaiqControlRequestAutoDecision('claude -p', false, { requestId: 'r', toolName, toolInput: {} }, { delegationServer: SERVER, ...options }).action;
        expect(decide(`mcp__${SERVER}__u_fo__ask`, { userMcpTools: true })).to.equal('allow');
        expect(decide(`mcp__${SERVER}__u_fo__ask`, {})).to.not.equal('allow');
        expect(decide(`mcp__${OTHER_SERVER}__u_fo__ask`, { userMcpTools: true })).to.not.equal('allow');
        expect(decide(`mcp__${SERVER}__preview_start`, {})).to.equal('allow');
    });
});
