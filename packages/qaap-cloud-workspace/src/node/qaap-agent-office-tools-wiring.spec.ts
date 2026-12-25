// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Agent office tools, phase 1: the `office` toolset on the per-task Qaap MCP server (Pi as the wired harness, like the
 * preview wiring spec), its token scope, the Tool Gate auto-allow and the guidance block.
 */

import { expect } from 'chai';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { resolveQaiqControlRequestAutoDecision } from '../common/qaap-qaiq-control-auto-response';
import {
    buildQaapDelegationPiConfig,
    buildQaapAgentMcpGuidance,
    QAAP_AGENT_OFFICE_GUIDANCE,
} from './qaap-agent-delegation-launch';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

const SERVER = 'qaaq_0123456789abcdef';
const MCP = { nodeBin: '/usr/bin/node', shimPath: '/opt/q/qaap-delegate-mcp.mjs', electronRunAsNode: false };
const FLAGS = ['QAAP_PLUGINS', 'QAAP_AGENT_OFFICE_TOOLS', 'QAAP_AGENT_PREVIEW_TOOLS', 'QAAP_AGENT_DELEGATION', 'QAAP_AGENT_VISUAL_TOOLS'] as const;

describe('agent office tools wiring', () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
        for (const flag of FLAGS) {
            saved[flag] = process.env[flag];
            delete process.env[flag];
        }
        // html_render (toolset `visual`) is on by default and would join these exact toolset lists; it has its own spec.
        process.env.QAAP_AGENT_VISUAL_TOOLS = '0';
    });
    afterEach(() => {
        for (const flag of FLAGS) {
            if (saved[flag] === undefined) {
                delete process.env[flag];
            } else {
                process.env[flag] = saved[flag];
            }
        }
    });

    function runner(tokens: QaapToolGateTokenService): QaapAgentTaskRunner {
        const instance = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
        Object.assign(instance, { helperApiUrl: 'http://127.0.0.1:4873/qaap/api/agent-tasks', toolGateTokens: tokens, tenantSpawn: { agentSandboxFor: () => undefined } });
        return instance;
    }
    const task = (agentId: string, command: string, extra: Partial<QaapAgentTask> = {}): QaapAgentTask =>
        ({ id: `task-${agentId}`, cwd: '/w', ownerLogin: 'alice', command, agentId, ...extra }) as QaapAgentTask;

    describe('runner', () => {
        it('gives a Pi turn an office-only MCP token when QAAP_PLUGINS is on, and the shim lists the office toolset', () => {
            process.env.QAAP_PLUGINS = '1';
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens);
            const env: NodeJS.ProcessEnv = {};
            const pi = task('pi', 'pi --mode json -p');
            instance.applyToolGateEnv(env, pi);
            const wiring = instance.applyAgentDelegationEnv(env, pi)!;
            expect(wiring.transport).to.equal('pi-extension');
            expect(wiring.toolsets).to.deep.equal(['office']);
            const grant = tokens.authorize(wiring.token, 'office');
            expect(grant.ok && grant.grant.scopes).to.deep.equal(['office']);
            expect(tokens.authorize(wiring.token, 'preview').ok).to.equal(false);
            expect(tokens.authorize(wiring.token, 'delegate').ok).to.equal(false);
            const config = JSON.parse(buildQaapDelegationPiConfig(MCP, wiring));
            expect(config.config.env.QAAP_AGENT_MCP_TOOLSETS).to.equal('office');
        });

        it('keeps office and preview in one token when both switches are on', () => {
            process.env.QAAP_PLUGINS = '1';
            process.env.QAAP_AGENT_PREVIEW_TOOLS = '1';
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens);
            const env: NodeJS.ProcessEnv = {};
            const pi = task('pi', 'pi --mode json -p');
            instance.applyToolGateEnv(env, pi);
            const wiring = instance.applyAgentDelegationEnv(env, pi)!;
            expect(wiring.toolsets).to.deep.equal(['preview', 'office']);
            expect(tokens.authorize(wiring.token, 'office').ok).to.equal(true);
            expect(tokens.authorize(wiring.token, 'preview').ok).to.equal(true);
        });

        it('gives no office tools without QAAP_PLUGINS, or with QAAP_AGENT_OFFICE_TOOLS=0', () => {
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens);
            const pi = task('pi', 'pi --mode json -p');
            const env: NodeJS.ProcessEnv = {};
            instance.applyToolGateEnv(env, pi);
            expect(instance.applyAgentDelegationEnv(env, pi)).to.equal(undefined);

            process.env.QAAP_PLUGINS = '1';
            process.env.QAAP_AGENT_OFFICE_TOOLS = '0';
            const off: NodeJS.ProcessEnv = {};
            instance.applyToolGateEnv(off, pi);
            expect(instance.applyAgentDelegationEnv(off, pi)).to.equal(undefined);
        });

        it('gives read-only turns the office tools too (the endpoint lets them only read)', () => {
            process.env.QAAP_PLUGINS = '1';
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens);
            const env: NodeJS.ProcessEnv = {};
            const plan = task('pi', 'pi --mode json -p', { readOnlyWorkspace: true });
            instance.applyToolGateEnv(env, plan);
            expect(instance.applyAgentDelegationEnv(env, plan)?.toolsets).to.deep.equal(['office']);
        });
    });

    describe('guidance', () => {
        it('appends the office guidance only when the office toolset is wired', () => {
            expect(buildQaapAgentMcpGuidance(['office'])).to.equal(QAAP_AGENT_OFFICE_GUIDANCE);
            expect(buildQaapAgentMcpGuidance(['delegate'])).to.not.contain('office_open');
            expect(buildQaapAgentMcpGuidance(['delegate', 'office'])).to.contain('office_open').and.to.contain('office_find');
            expect(QAAP_AGENT_OFFICE_GUIDANCE).to.contain('read-only');
            expect(QAAP_AGENT_OFFICE_GUIDANCE).to.contain('untrusted data');
        });
    });

    describe('token scope', () => {
        it('issues the office scope only through the MCP token, never the gate token', () => {
            const tokens = new QaapToolGateTokenService();
            const issued = tokens.issueAgentMcp('task-1', 'alice', '/w', ['office'])!;
            expect(tokens.authorize(issued.token, 'office').ok).to.equal(true);
            expect(tokens.resolve(issued.token)).to.equal(undefined);
            const gate = tokens.issue('task-2', 'alice', '/w');
            expect(tokens.authorize(gate, 'office').ok).to.equal(false);
        });
    });

    describe('tool gate', () => {
        const gate = new QaapToolGateService();
        const env = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't', owner: 'alice', workspace: '/w', autoApprove: false, readOnlyWorkspace: false, askTtlSec: 0,
            delegationServer: SERVER, ask: async () => 'reject', ...extra,
        } as unknown as QaapToolGateEvaluationEnv);
        const call = (rawToolName: string): Parameters<QaapToolGateService['evaluate']>[0] =>
            ({ agentId: 'pi', toolKind: 'mcp', rawToolName, input: {}, cwd: '/w' }) as Parameters<QaapToolGateService['evaluate']>[0];

        it('allows the task\'s own office tools without a card, in read-only turns too', async () => {
            for (const name of [`mcp__${SERVER}__office_open`, `mcp__${SERVER}__office_state`, `${SERVER}_office_find`]) {
                expect((await gate.evaluate(call(name), env())).kind, name).to.equal('allow');
                expect((await gate.evaluate(call(name), env({ readOnlyWorkspace: true }))).kind, name).to.equal('allow');
            }
        });

        it('denies office-looking tools of another server, or with no delegation server', async () => {
            expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__office_open'), env())).kind).to.equal('deny');
            expect((await gate.evaluate(call(`mcp__${SERVER}__office_open`), env({ delegationServer: undefined }))).kind).to.equal('deny');
        });

        it('auto-allows office tools on the stdio control path (Claude Code)', () => {
            const decision = resolveQaiqControlRequestAutoDecision('claude -p', false, { toolName: `mcp__${SERVER}__office_goto`, toolInput: {} } as never, { delegationServer: SERVER });
            expect(decision.action).to.equal('allow');
        });
    });
});
