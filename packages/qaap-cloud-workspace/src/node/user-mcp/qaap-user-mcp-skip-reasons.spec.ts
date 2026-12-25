// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * A turn whose conversation has user MCP servers attached must never lose the `user` toolset in silence (staging,
 * 2 Dec 2026: OpenCode's gate-plugin probe failed, the runner dropped the Qaap MCP server without a word and the agent
 * answered "no tool starts with u_fo"). Every way of losing it now leaves one line with a fixed reason code, and a turn
 * that carries only the user's tools no longer depends on that plugin.
 */

import { expect } from 'chai';
import type { QaapAgentTask } from '../../common/qaap-agent-task';
import { QAAP_USER_MCP_AGENT_TOOLS_ENV } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { opencodeGatePluginSeeded } from '../qaap-tool-gate-opencode-adapter';
import { QAAP_OPENCODE_GATE_PROBE } from '../qaap-tool-gate-opencode-probe';
import { applyQaapOpencodeDelegation, qaapOpencodeDelegationRefusal, qaapOpencodeToolsetsForGatePlugin } from '../qaap-agent-delegation-launch';
import { QaapAgentTaskRunner } from '../qaap-agent-task-runner';
import { QaapToolGateTokenService } from '../qaap-tool-gate-token-service';
import type { QaapUserMcpAgentService } from './qaap-user-mcp-agent-service';

const FLAGS = ['QAAP_AGENT_PREVIEW_TOOLS', 'QAAP_AGENT_DELEGATION', QAAP_USER_MCP_AGENT_TOOLS_ENV] as const;
const NOTICE = /^\[qaap-user-mcp\] task (task-[a-z-]+): servers are attached but this turn has no user tools \(([^)]+)\)$/;

describe('turns that lose the user MCP toolset say why', () => {
    // html_render (toolset `visual`) is on by default and would join these exact toolset lists; it has its own spec.
    before(() => { process.env.QAAP_AGENT_VISUAL_TOOLS = '0'; });
    after(() => { delete process.env.QAAP_AGENT_VISUAL_TOOLS; });
    const saved: Record<string, string | undefined> = {};
    const warnings: string[] = [];
    let realWarn: typeof console.warn;
    let hasTurn: boolean;
    let attachments: boolean;

    beforeEach(() => {
        for (const flag of FLAGS) {
            saved[flag] = process.env[flag];
            delete process.env[flag];
        }
        warnings.length = 0;
        realWarn = console.warn;
        console.warn = (...args: unknown[]): void => { warnings.push(args.map(String).join(' ')); };
        hasTurn = true;
        attachments = true;
        QAAP_OPENCODE_GATE_PROBE.record({ ok: true, reason: 'ok', key: 'k' });
    });
    afterEach(() => {
        console.warn = realWarn;
        QAAP_OPENCODE_GATE_PROBE.record(undefined);
        for (const flag of FLAGS) {
            if (saved[flag] === undefined) {
                delete process.env[flag];
            } else {
                process.env[flag] = saved[flag];
            }
        }
    });

    const runner = (extra: Record<string, unknown> = {}): QaapAgentTaskRunner => {
        const instance = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
        const userMcpAgent = {
            hasTurn: () => hasTurn,
            guidance: () => 'guidance',
            release: () => undefined,
            detachedHint: () => undefined,
            hasAttachments: () => attachments,
            prepareTurn: async () => true,
        } as unknown as QaapUserMcpAgentService;
        Object.assign(instance, {
            helperApiUrl: 'http://127.0.0.1:4873/qaap/api/agent-tasks',
            toolGateTokens: new QaapToolGateTokenService(),
            tenantSpawn: { agentSandboxFor: () => undefined },
            userMcpAgent,
            conversationIdForTask: () => 'conv-1',
            ...extra,
        });
        return instance;
    };
    const task = (agentId: string, command: string, extra: Partial<QaapAgentTask> = {}): QaapAgentTask =>
        ({ id: `task-${agentId}`, cwd: '/w', ownerLogin: 'alice', command, agentId, ...extra }) as QaapAgentTask;
    const reasons = (): string[] => warnings.map(line => NOTICE.exec(line)?.[2] ?? `UNEXPECTED: ${line}`);

    describe('what the notice says', () => {

        it('no gate token: an HTTP-gated harness (OpenCode here) that never got its token', () => {
            expect(runner().applyAgentDelegationEnv({}, task('opencode', 'opencode run'))).to.equal(undefined);
            expect(reasons()).to.deep.equal(['no-gate-token']);
        });

        it('a harness without an MCP transport', () => {
            expect(runner().applyAgentDelegationEnv({}, task('custom-cli', 'my-agent'))).to.equal(undefined);
            expect(reasons()).to.deep.equal(['no-mcp-transport:none']);
        });

        it('no address the agent can reach the backend on', () => {
            const instance = runner({ resolveAgentReachableOrigin: () => undefined });
            expect(instance.applyAgentDelegationEnv({}, task('claude', 'claude -p'))).to.equal(undefined);
            expect(reasons()).to.deep.equal(['no-reachable-origin']);
        });

        it('no token service on this backend', () => {
            expect(runner({ toolGateTokens: undefined }).applyAgentDelegationEnv({}, task('claude', 'claude -p'))).to.equal(undefined);
            expect(reasons()).to.deep.equal(['no-token-service']);
        });

        it('a task sandbox without its shared directory', () => {
            const instance = runner({ tenantSpawn: { agentSandboxFor: () => ({}) } });
            expect(instance.applyAgentDelegationEnv({}, task('claude', 'claude -p'))).to.equal(undefined);
            expect(reasons()).to.deep.equal(['no-sandbox-shared-root']);
        });

        it('says it once per turn, even when the turn would also have lost other toolsets', () => {
            process.env.QAAP_AGENT_PREVIEW_TOOLS = '1';
            process.env.QAAP_AGENT_DELEGATION = '1';
            expect(runner().applyAgentDelegationEnv({}, task('opencode', 'opencode run', { delegationRole: 'parent' }))).to.equal(undefined);
            expect(reasons()).to.have.length(1);
        });

        it('only ever names the task and a fixed code: no server name, owner, token or path', () => {
            runner().applyAgentDelegationEnv({}, task('opencode', 'opencode run'));
            runner().applyAgentDelegationEnv({}, task('custom-cli', 'my-agent'));
            for (const line of warnings) {
                expect(line).to.match(NOTICE);
                expect(line).to.not.contain('alice').and.not.contain('/w');
            }
        });
    });

    describe('when it stays silent', () => {

        it('a turn that got the toolset', () => {
            const env: NodeJS.ProcessEnv = {};
            const instance = runner();
            instance.applyToolGateEnv(env, task('claude', 'claude -p'));
            expect(instance.applyAgentDelegationEnv(env, task('claude', 'claude -p'))?.toolsets).to.deep.equal(['user']);
            expect(warnings).to.deep.equal([]);
        });

        it('a turn without a snapshot (nothing attached) and a delegated child', () => {
            hasTurn = false;
            runner().applyAgentDelegationEnv({}, task('opencode', 'opencode run'));
            hasTurn = true;
            runner().applyAgentDelegationEnv({}, task('opencode', 'opencode run', { delegationRole: 'child' }));
            expect(warnings).to.deep.equal([]);
        });
    });

    describe('preparing the turn', () => {

        it('says so when the backend switch is off and servers are attached; silent when nothing is attached', async () => {
            process.env[QAAP_USER_MCP_AGENT_TOOLS_ENV] = '0';
            await runner().prepareUserMcpTurn(task('opencode', 'opencode run'));
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.contain('(disabled-by-env)').and.to.contain('task-opencode');
            warnings.length = 0;
            attachments = false;
            await runner().prepareUserMcpTurn(task('opencode', 'opencode run'));
            expect(warnings).to.deep.equal([]);
        });

        it('noteUserMcpSkipped is silent for a turn that has no snapshot', () => {
            hasTurn = false;
            runner().noteUserMcpSkipped('task-x', 'whatever');
            expect(warnings).to.deep.equal([]);
        });
    });

    describe('OpenCode whose gate-plugin probe failed (the staging case)', () => {

        /** What the spawn does up to the OpenCode branch, with the probe failing. */
        const staging = (): { env: NodeJS.ProcessEnv; wiring: NonNullable<ReturnType<QaapAgentTaskRunner['applyAgentDelegationEnv']>> } => {
            QAAP_OPENCODE_GATE_PROBE.record({ ok: false, reason: 'This OpenCode did not load the Qaap gate plugin.', key: 'k' });
            const env: NodeJS.ProcessEnv = { OPENCODE_PERMISSION: '{"bash":"ask"}' };
            const instance = runner({ isProjectFolderTrusted: () => true });
            instance.applyToolGateEnv(env, task('opencode', 'opencode run'));
            const wiring = instance.applyAgentDelegationEnv(env, task('opencode', 'opencode run'))!;
            return { env, wiring };
        };

        it('has the gate token but no plugin, and still gets the user toolset', () => {
            const { env, wiring } = staging();
            expect(env.QAAP_GATE_TOKEN).to.be.a('string');
            expect(opencodeGatePluginSeeded(env)).to.equal(false);
            expect(wiring.transport).to.equal('opencode-config');
            expect(wiring.toolsets).to.deep.equal(['user']);
            expect(qaapOpencodeDelegationRefusal(wiring.toolsets, opencodeGatePluginSeeded(env))).to.equal(undefined);
            expect(warnings).to.deep.equal([]);
        });

        it('writes the MCP server into OpenCode\'s inline config with the user toolset and only a token FILE path', () => {
            const { env, wiring } = staging();
            const written: string[] = [];
            expect(applyQaapOpencodeDelegation(env, 'task-opencode', wiring, undefined, (_task, token) => { written.push(token); return '/run/q/token'; })).to.equal(true);
            const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT as string);
            const entry = config.mcp[wiring.mcpServerName];
            expect(entry.environment.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');
            expect(JSON.stringify(config)).to.not.contain(written[0]);
            expect(env.OPENCODE_CONFIG_CONTENT).to.not.contain(env.QAAP_GATE_TOKEN as string);
        });

        it('refuses delegation and preview without the plugin, with a reason, and keeps refusing mixed toolsets', () => {
            expect(qaapOpencodeDelegationRefusal(undefined, false)).to.equal('opencode-gate-plugin-not-loaded');
            expect(qaapOpencodeDelegationRefusal(['delegate'], false)).to.equal('opencode-gate-plugin-not-loaded');
            expect(qaapOpencodeDelegationRefusal(['preview'], false)).to.equal('opencode-gate-plugin-not-loaded');
            expect(qaapOpencodeDelegationRefusal(['preview', 'user'], false)).to.equal('opencode-gate-plugin-not-loaded');
            expect(qaapOpencodeDelegationRefusal(['delegate', 'preview', 'user'], false)).to.equal('opencode-gate-plugin-not-loaded');
            expect(qaapOpencodeDelegationRefusal([], false)).to.equal('opencode-gate-plugin-not-loaded');
        });

        it('allows everything when the plugin loaded, and the user toolset alone when it did not', () => {
            for (const toolsets of [undefined, ['delegate'], ['preview'], ['user'], ['delegate', 'preview', 'user']] as const) {
                expect(qaapOpencodeDelegationRefusal(toolsets, true), JSON.stringify(toolsets)).to.equal(undefined);
            }
            expect(qaapOpencodeDelegationRefusal(['user'], false)).to.equal(undefined);
        });

        it('without the plugin keeps the user tools of a mixed turn and drops delegation and preview (production: delegation on)', () => {
            expect(qaapOpencodeToolsetsForGatePlugin(['delegate', 'preview', 'user'], false)).to.deep.equal(['user']);
            expect(qaapOpencodeToolsetsForGatePlugin(['delegate', 'user'], false)).to.deep.equal(['user']);
            expect(qaapOpencodeToolsetsForGatePlugin(['user'], false)).to.deep.equal(['user']);
            expect(qaapOpencodeToolsetsForGatePlugin(['delegate', 'preview'], false)).to.equal(undefined);
            expect(qaapOpencodeToolsetsForGatePlugin(undefined, false)).to.equal(undefined);
            expect(qaapOpencodeToolsetsForGatePlugin(['delegate', 'preview', 'user'], true)).to.equal('all');
            expect(qaapOpencodeToolsetsForGatePlugin(undefined, true)).to.equal('all');
        });

        it('with the plugin loaded the turn is wired as before (plugin seeded)', () => {
            QAAP_OPENCODE_GATE_PROBE.record({ ok: true, reason: 'ok', key: 'k' });
            const env: NodeJS.ProcessEnv = {};
            const instance = runner({ isProjectFolderTrusted: () => true });
            instance.applyToolGateEnv(env, task('opencode', 'opencode run'));
            expect(opencodeGatePluginSeeded(env)).to.equal(true);
            expect(instance.applyAgentDelegationEnv(env, task('opencode', 'opencode run'))?.toolsets).to.deep.equal(['user']);
        });
    });
});
