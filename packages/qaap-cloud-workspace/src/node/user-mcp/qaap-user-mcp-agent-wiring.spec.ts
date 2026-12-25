// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The `user` toolset on the per-task `qaaq` MCP server: when a turn gets it, the `mcp` token scope that goes with it,
 * and that every harness transport that carries the preview tools carries it too.
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapAgentTask } from '../../common/qaap-agent-task';
import { QAAP_BUILTIN_AGENT_DEFINITIONS } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { QAAP_USER_MCP_AGENT_TOOLS_ENV } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import {
    QAAP_AGENT_DELEGATION_GUIDANCE,
    QAAP_AGENT_PREVIEW_GUIDANCE,
    applyQaapAgyPreviewMcp,
    applyQaapCopilotPreviewMcp,
    applyQaapCursorPreviewMcp,
    applyQaapGeminiPreviewMcp,
    applyQaapGrokPreviewMcp,
    buildQaapAgentMcpGuidance,
    buildQaapDelegationMcpConfig,
    buildQaapDelegationPiConfig,
    releaseQaapDelegationMcpConfigFile,
    withQaapDelegationOpencodeMcp,
} from '../qaap-agent-delegation-launch';
import { buildQaapAcpDelegationMcpServers } from '../harness/acp/qaap-acp-bridge-launch';
import { QaapAgentTaskRunner } from '../qaap-agent-task-runner';
import { QaapCodexGateOverlayBuilder } from '../qaap-codex-gate-overlay';
import { QaapToolGateTokenService } from '../qaap-tool-gate-token-service';
import type { QaapUserMcpAgentService } from './qaap-user-mcp-agent-service';
import { formatQaapUserMcpDetachedHintNote } from './qaap-user-mcp-detached-hint-note';
import { pinQaapAcpFlavorsNative } from '../test/qaap-acp-native-test-env';

const SERVER = 'qaaq_0123456789abcdef';
const MCP = { nodeBin: '/usr/bin/node', shimPath: '/opt/q/qaap-delegate-mcp.mjs', electronRunAsNode: false };
const FLAGS = ['QAAP_AGENT_PREVIEW_TOOLS', 'QAAP_AGENT_DELEGATION', QAAP_USER_MCP_AGENT_TOOLS_ENV] as const;
const GUIDANCE = 'Tools named u_<server>__<tool> belong to MCP servers the user connected (FO).';

interface PreparedTurn {
    readonly taskId: string;
    readonly owner: string;
    readonly conversationId?: string;
    readonly readOnly: boolean;
    readonly attended: boolean;
}

describe('user MCP tools on the per-task qaaq server', () => {
    // html_render (toolset `visual`) is on by default and would join these exact toolset lists; it has its own spec.
    before(() => { process.env.QAAP_AGENT_VISUAL_TOOLS = '0'; });
    after(() => { delete process.env.QAAP_AGENT_VISUAL_TOOLS; });
    const saved: Record<string, string | undefined> = {};
    let prepared: PreparedTurn[];
    let released: string[];
    let hasTurn: boolean;
    let prepareFails: boolean;

    beforeEach(() => {
        for (const flag of FLAGS) {
            saved[flag] = process.env[flag];
            delete process.env[flag];
        }
        prepared = [];
        released = [];
        hasTurn = true;
        prepareFails = false;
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

    const userMcpAgent = (): QaapUserMcpAgentService => ({
        hasTurn: () => hasTurn,
        guidance: () => GUIDANCE,
        release: (taskId: string) => { released.push(taskId); },
        hasAttachments: () => false,
        prepareTurn: async (request: PreparedTurn) => {
            if (prepareFails) {
                throw new Error('boom');
            }
            prepared.push(request);
            return true;
        },
    } as unknown as QaapUserMcpAgentService);

    function runner(tokens: QaapToolGateTokenService, extra: Record<string, unknown> = {}): QaapAgentTaskRunner {
        const instance = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
        Object.assign(instance, {
            helperApiUrl: 'http://127.0.0.1:4873/qaap/api/agent-tasks',
            toolGateTokens: tokens,
            tenantSpawn: { agentSandboxFor: () => undefined },
            userMcpAgent: userMcpAgent(),
            conversationIdForTask: (taskId: string) => taskId === 'task-claude' ? 'conv-7' : undefined,
            ...extra,
        });
        return instance;
    }
    const task = (agentId: string, command: string, extra: Partial<QaapAgentTask> = {}): QaapAgentTask =>
        ({ id: `task-${agentId}`, cwd: '/w', ownerLogin: 'alice', command, agentId, ...extra }) as QaapAgentTask;

    describe('which turns get the user toolset', () => {
        // The native transports listed below: ACP is on by default, so the kill switches are off here.
        let restoreAcpEnv: () => void = () => undefined;
        beforeEach(() => { restoreAcpEnv = pinQaapAcpFlavorsNative(['copilot', 'grok', 'antigravity']); });
        afterEach(() => restoreAcpEnv());

        it('a turn with an attached server gets it alone, with the mcp scope and nothing else', () => {
            const tokens = new QaapToolGateTokenService();
            const wiring = runner(tokens).applyAgentDelegationEnv({}, task('claude', 'claude -p'))!;
            expect(wiring.transport).to.equal('claude-mcp-config');
            expect(wiring.toolsets).to.deep.equal(['user']);
            expect(wiring.userMcpGuidance).to.equal(GUIDANCE);
            expect(tokens.authorize(wiring.token, 'mcp').ok).to.equal(true);
            for (const scope of ['delegate', 'preview', 'gate', 'git', 'bg'] as const) {
                expect(tokens.authorize(wiring.token, scope).ok, scope).to.equal(false);
            }
            expect(tokens.hasScope('task-claude', 'mcp')).to.equal(true);
            expect(JSON.parse(buildQaapDelegationMcpConfig(MCP, wiring)).mcpServers[wiring.mcpServerName].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');
        });

        it('a turn without an attached server gets nothing (and nothing is issued)', () => {
            hasTurn = false;
            const tokens = new QaapToolGateTokenService();
            expect(runner(tokens).applyAgentDelegationEnv({}, task('claude', 'claude -p'))).to.equal(undefined);
            expect(tokens.hasScope('task-claude', 'mcp')).to.equal(false);
        });

        it('next to delegation and preview it shares their one token and the shim\'s toolsets list', () => {
            process.env.QAAP_AGENT_PREVIEW_TOOLS = '1';
            process.env.QAAP_AGENT_DELEGATION = '1';
            const tokens = new QaapToolGateTokenService();
            const wiring = runner(tokens).applyAgentDelegationEnv({}, task('claude', 'claude -p', { delegationRole: 'parent' }))!;
            expect(wiring.toolsets).to.deep.equal(['delegate', 'preview', 'user']);
            const grant = tokens.authorize(wiring.token, 'mcp');
            expect(grant.ok && grant.grant.scopes).to.deep.equal(['delegate', 'preview', 'mcp']);
            expect(JSON.parse(buildQaapDelegationMcpConfig(MCP, wiring)).mcpServers[wiring.mcpServerName].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('delegate,preview,user');
        });

        it('with only preview on and no attached server the turn is exactly what it was', () => {
            process.env.QAAP_AGENT_PREVIEW_TOOLS = '1';
            hasTurn = false;
            const tokens = new QaapToolGateTokenService();
            const wiring = runner(tokens).applyAgentDelegationEnv({}, task('claude', 'claude -p'))!;
            expect(wiring.toolsets).to.deep.equal(['preview']);
            expect(wiring.userMcpGuidance).to.equal(undefined);
            expect(tokens.authorize(wiring.token, 'mcp').ok).to.equal(false);
        });

        it('a delegated child never gets the user toolset, whatever is attached to its parent', () => {
            const tokens = new QaapToolGateTokenService();
            expect(runner(tokens).applyAgentDelegationEnv({}, task('claude', 'claude -p', { delegationRole: 'child' }))).to.equal(undefined);
        });

        it('a read-only turn gets it: the endpoint refuses what is not read-only', () => {
            const wiring = runner(new QaapToolGateTokenService()).applyAgentDelegationEnv({}, task('claude', 'claude -p', { readOnlyWorkspace: true }))!;
            expect(wiring.toolsets).to.deep.equal(['user']);
        });

        it('without a token service or without the user MCP service the turn gets nothing', () => {
            expect(runner(new QaapToolGateTokenService(), { userMcpAgent: undefined }).applyAgentDelegationEnv({}, task('claude', 'claude -p'))).to.equal(undefined);
            expect(runner(undefined as never).applyAgentDelegationEnv({}, task('claude', 'claude -p'))).to.equal(undefined);
        });

        it('every harness that carries the preview tools over MCP carries the user toolset too', () => {
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens);
            const expected: Array<[string, string, string]> = [
                ['claude', 'claude -p', 'claude-mcp-config'],
                ['codex', 'codex exec', 'codex-config'],
                ['pi', 'pi --mode json -p', 'pi-extension'],
                ['opencode', 'opencode run', 'opencode-config'],
                ['copilot', 'copilot --autopilot --yolo', 'copilot-mcp-config'],
                ['grok', 'grok --always-approve', 'grok-config'],
                ['cursor', 'cursor-agent -p --force --trust --approve-mcps', 'cursor-plugin-dir'],
                ['antigravity', 'agy -p', 'antigravity-mcp-config'],
                ['gemini', 'gemini -p', 'antigravity-mcp-config'],
                ['openclaude', 'openclaude -p', 'claude-mcp-config'],
                ['qaiq', 'qaiq -p', 'claude-mcp-config'],
            ];
            const covered = new Set(expected.map(([agentId]) => agentId));
            for (const definition of QAAP_BUILTIN_AGENT_DEFINITIONS) {
                expect(covered.has(definition.id), `built-in harness ${definition.id} is covered`).to.equal(true);
            }
            for (const [agentId, command, transport] of expected) {
                const env: NodeJS.ProcessEnv = {};
                const turn = task(agentId, command);
                instance.applyToolGateEnv(env, turn);
                const wiring = instance.applyAgentDelegationEnv(env, turn);
                expect(wiring, agentId).to.not.equal(undefined);
                expect(wiring!.transport, agentId).to.equal(transport);
                expect(wiring!.toolsets, agentId).to.deep.equal(['user']);
                expect(wiring!.userMcpGuidance, agentId).to.equal(GUIDANCE);
                expect(tokens.authorize(wiring!.token, 'mcp').ok, agentId).to.equal(true);
                expect(tokens.authorize(wiring!.token, 'preview').ok, agentId).to.equal(false);
            }
        });
    });

    describe('every transport hands the toolsets to the shim', () => {
        const wiring = { mcpServerName: SERVER, url: 'http://127.0.0.1:4873', token: 'secret-user-mcp-tok', toolsets: ['user' as const], userMcpGuidance: GUIDANCE };

        it('through its config file, overlay or server list', () => {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-wiring-'));
            const quote = (value: string): string => `'${value}'`;
            try {
                expect(JSON.parse(buildQaapDelegationMcpConfig(MCP, wiring)).mcpServers[SERVER].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');
                expect(JSON.parse(buildQaapDelegationPiConfig(MCP, wiring)).config.env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');
                expect(JSON.parse(withQaapDelegationOpencodeMcp(undefined, MCP, wiring, '/tmp/tok')).mcp[SERVER].environment.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');
                expect(JSON.parse(buildQaapAcpDelegationMcpServers(MCP, wiring, '/tmp/tok'))[0].env).to.deep.include({ name: 'QAAP_AGENT_MCP_TOOLSETS', value: 'user' });
                const toml = QaapCodexGateOverlayBuilder.renderConfigToml({
                    cwd: '/w', folderTrusted: true, hookStateKey: 'k', trustedHash: 'sha256:x', sourceConfig: undefined,
                    delegationMcp: { ...MCP, serverName: SERVER, instructions: buildQaapAgentMcpGuidance(wiring.toolsets, GUIDANCE), toolsets: wiring.toolsets },
                });
                expect(toml).to.contain('env = { QAAP_AGENT_MCP_TOOLSETS = "user" }').and.contain(GUIDANCE);
                expect(toml).to.not.contain(wiring.token);

                const copilot = applyQaapCopilotPreviewMcp('copilot --yolo', 't-copilot', wiring, undefined, quote, { options: MCP })!;
                const copilotFile = /--additional-mcp-config '@([^']+)'/.exec(copilot)![1];
                expect(JSON.parse(fs.readFileSync(copilotFile, 'utf8')).mcpServers[SERVER].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');

                const grantHome = path.join(tmp, 'grok-src');
                fs.mkdirSync(grantHome, { recursive: true });
                const grokEnv: NodeJS.ProcessEnv = {};
                expect(applyQaapGrokPreviewMcp(grokEnv, 't-grok', wiring, undefined, { options: MCP }, grantHome)).to.equal(true);
                expect(fs.readFileSync(path.join(grokEnv.GROK_HOME!, 'config.toml'), 'utf8')).to.contain('QAAP_AGENT_MCP_TOOLSETS = "user"');

                const cursor = applyQaapCursorPreviewMcp('cursor-agent -p', 't-cursor', wiring, undefined, quote, { options: MCP })!;
                const pluginDir = /--plugin-dir '([^']+)'/.exec(cursor)![1];
                expect(JSON.parse(fs.readFileSync(path.join(pluginDir, '.mcp.json'), 'utf8')).mcpServers[SERVER].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');

                const geminiEnv: NodeJS.ProcessEnv = { GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(tmp, 'gemini.json') };
                expect(applyQaapGeminiPreviewMcp(geminiEnv, 't-gemini', wiring, undefined, { options: MCP })).to.equal(true);
                expect(JSON.parse(fs.readFileSync(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH!, 'utf8')).mcpServers[SERVER].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');

                const agyConfig = path.join(tmp, 'mcp_config.json');
                expect(applyQaapAgyPreviewMcp({}, 't-agy', wiring, undefined, { options: MCP }, agyConfig)).to.equal(true);
                expect(JSON.parse(fs.readFileSync(agyConfig, 'utf8')).mcpServers[SERVER].env.QAAP_AGENT_MCP_TOOLSETS).to.equal('user');
            } finally {
                for (const id of ['t-copilot', 't-grok', 't-cursor', 't-gemini', 't-agy']) {
                    releaseQaapDelegationMcpConfigFile(id);
                }
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        });

        it('appends the turn\'s own guidance after the static ones, only for the user toolset', () => {
            expect(buildQaapAgentMcpGuidance(['user'], GUIDANCE)).to.equal(GUIDANCE);
            expect(buildQaapAgentMcpGuidance(['delegate', 'preview', 'user'], GUIDANCE)).to.equal(
                [QAAP_AGENT_DELEGATION_GUIDANCE, QAAP_AGENT_PREVIEW_GUIDANCE, GUIDANCE].join('\n\n'));
            expect(buildQaapAgentMcpGuidance(['user'])).to.equal('');
            expect(buildQaapAgentMcpGuidance(['preview'], GUIDANCE)).to.equal(QAAP_AGENT_PREVIEW_GUIDANCE);
            expect(buildQaapAgentMcpGuidance()).to.equal(QAAP_AGENT_DELEGATION_GUIDANCE);
        });
    });

    describe('the note about detached servers for the turn prompt', () => {
        const DETACHED = 'The user has MCP servers connected in Qaap that are not enabled for this conversation: fo.';
        let asked: Array<{ owner: string; conversationId: string | undefined; attended: boolean }>;
        const detachedAgent = (hint: () => string | undefined = () => DETACHED): Record<string, unknown> => ({
            userMcpAgent: {
                detachedHint: (owner: string, conversationId: string | undefined, attended: boolean) => {
                    asked.push({ owner, conversationId, attended });
                    return hint();
                },
            },
        });

        beforeEach(() => {
            asked = [];
        });

        it('an OpenCode turn with no Qaap toolset at all gets the note', () => {
            hasTurn = false;
            const hint = runner(new QaapToolGateTokenService(), detachedAgent()).userMcpDetachedHintForTask(task('opencode', 'opencode run'));
            expect(hint).to.equal(DETACHED);
            expect(asked).to.deep.equal([{ owner: 'alice', conversationId: undefined, attended: false }]);
        });

        it('the note becomes the turn preamble block of such a turn, and a turn with no note has no block', () => {
            hasTurn = false;
            const instance = runner(new QaapToolGateTokenService(), detachedAgent());
            expect(formatQaapUserMcpDetachedHintNote(instance.userMcpDetachedHintForTask(task('opencode', 'opencode run'))))
                .to.equal(`[Qaap note] ${DETACHED}`);
            expect(formatQaapUserMcpDetachedHintNote(runner(new QaapToolGateTokenService()).userMcpDetachedHintForTask(task('opencode', 'opencode run'))))
                .to.equal(undefined);
        });

        it('a delegated child never gets it', () => {
            const hint = runner(new QaapToolGateTokenService(), detachedAgent())
                .userMcpDetachedHintForTask(task('opencode', 'opencode run', { delegationRole: 'child' }));
            expect(hint).to.equal(undefined);
            expect(asked).to.deep.equal([]);
        });

        it('a backend with the user tools switched off gets no note', () => {
            process.env[QAAP_USER_MCP_AGENT_TOOLS_ENV] = '0';
            expect(runner(new QaapToolGateTokenService(), detachedAgent()).userMcpDetachedHintForTask(task('opencode', 'opencode run')))
                .to.equal(undefined);
            expect(asked).to.deep.equal([]);
        });

        it('a turn a person started, or one that asks questions, counts as attended; a routine turn does not', () => {
            const instance = runner(new QaapToolGateTokenService(), detachedAgent());
            instance.userMcpDetachedHintForTask(task('opencode', 'opencode run', { startedByPerson: true }));
            instance.userMcpDetachedHintForTask(task('opencode', 'opencode run', { interactiveQuestions: true }));
            instance.userMcpDetachedHintForTask(task('opencode', 'opencode run'));
            expect(asked.map(entry => entry.attended)).to.deep.equal([true, true, false]);
        });

        it('the conversation of the task is passed along', () => {
            runner(new QaapToolGateTokenService(), detachedAgent()).userMcpDetachedHintForTask(task('claude', 'claude -p'));
            expect(asked).to.deep.equal([{ owner: 'alice', conversationId: 'conv-7', attended: false }]);
        });

        it('a failing note is no note: the turn starts with its prompt unchanged and nothing throws', () => {
            const instance = runner(new QaapToolGateTokenService(), detachedAgent(() => { throw new Error('boom'); }));
            let hint: string | undefined = DETACHED;
            expect(() => { hint = instance.userMcpDetachedHintForTask(task('opencode', 'opencode run')); }).to.not.throw();
            expect(hint).to.equal(undefined);
            expect(formatQaapUserMcpDetachedHintNote(hint)).to.equal(undefined);
        });
    });

    describe('preparing the turn', () => {

        it('snapshots the tools of the task\'s own conversation for its owner', async () => {
            await runner(new QaapToolGateTokenService()).prepareUserMcpTurn(task('claude', 'claude -p', { readOnlyWorkspace: true }));
            expect(prepared).to.deep.equal([{ taskId: 'task-claude', owner: 'alice', conversationId: 'conv-7', readOnly: true, attended: false }]);
            expect(released, 'the previous snapshot of the task is dropped first').to.deep.equal(['task-claude']);
        });

        it('skips a delegated child and a runtime where the switch is off', async () => {
            const instance = runner(new QaapToolGateTokenService());
            await instance.prepareUserMcpTurn(task('claude', 'claude -p', { delegationRole: 'child' }));
            process.env[QAAP_USER_MCP_AGENT_TOOLS_ENV] = '0';
            await instance.prepareUserMcpTurn(task('claude', 'claude -p'));
            expect(prepared).to.deep.equal([]);
        });

        it('takes the local login for a local runtime and nothing for an ownerless task on a tenant backend', async () => {
            const instance = runner(new QaapToolGateTokenService());
            await instance.prepareUserMcpTurn(task('claude', 'claude -p', { ownerLogin: undefined }));
            expect(prepared.map(request => request.owner)).to.deep.equal(['_dev']);
            const previousMode = process.env.QAAP_TENANT_BACKEND_MODE;
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            try {
                await instance.prepareUserMcpTurn(task('claude', 'claude -p', { ownerLogin: undefined }));
            } finally {
                if (previousMode === undefined) {
                    delete process.env.QAAP_TENANT_BACKEND_MODE;
                } else {
                    process.env.QAAP_TENANT_BACKEND_MODE = previousMode;
                }
            }
            expect(prepared).to.have.length(1);
        });

        it('never throws: a failing snapshot means a turn without the tools', async () => {
            prepareFails = true;
            await runner(new QaapToolGateTokenService()).prepareUserMcpTurn(task('claude', 'claude -p'));
            expect(prepared).to.deep.equal([]);
        });

        it('does nothing on a runner without the user MCP service', async () => {
            await runner(new QaapToolGateTokenService(), { userMcpAgent: undefined }).prepareUserMcpTurn(task('claude', 'claude -p'));
            expect(prepared).to.deep.equal([]);
            expect(released).to.deep.equal([]);
        });
    });
});
