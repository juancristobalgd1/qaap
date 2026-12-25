// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * On-demand Qaap agent tools (doc/qaap-agent-on-demand-tools.md): the hot/cold planner, the prompt stubs, the
 * system-prompt guidance, the gate rules for `qaaq_tools` / `qaaq_call`, the Claude Tool Search switch and the
 * per-conversation MCP server name. Every switch off reproduces the behaviour before.
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pinQaapAcpFlavorsNative } from './test/qaap-acp-native-test-env';
import { pathToFileURL } from 'url';
import {
    hasCustomAnthropicBaseUrl,
    isQaapAgentToolCategoryHot,
    isQaapAgentToolsOnDemandEnabled,
    QaapAgentToolPlanner,
    resolveQaapAgentHotToolsets,
    type QaapAgentToolPlan,
} from '../common/qaap-agent-tool-plan';
import {
    appendAgentDefaultWorkflowToPrompt,
    buildAgentPreviewToolsOnDemandPromptBlock,
    buildAgentPreviewToolsPromptBlock,
    buildAgentTerminalToolsPromptBlock,
    type QaapAgentDefaultWorkflowOptions,
} from '../common/qaap-agent-default-workflow';
import { resolveQaiqControlRequestAutoDecision } from '../common/qaap-qaiq-control-auto-response';
import {
    buildQaapAgentMcpGuidance,
    QAAP_AGENT_DELEGATION_GUIDANCE,
    QAAP_AGENT_OFFICE_GUIDANCE,
    QAAP_AGENT_PREVIEW_DIVE_GUIDANCE,
    QAAP_AGENT_SECRET_GUIDANCE,
    QAAP_AGENT_TERMINAL_GUIDANCE,
    buildQaapDelegationMcpConfig,
} from './qaap-agent-delegation-launch';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { QaapCodexGateOverlayBuilder } from './qaap-codex-gate-overlay';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { resolveQaapAcpBridgePath } from './harness/acp/qaap-acp-bridge-launch';

const SERVER = 'qaaq_0123456789abcdef';

describe('on-demand agent tools', () => {
    // html_render (toolset `visual`) is on by default and would join these exact toolset lists; it has its own spec.
    before(() => { process.env.QAAP_AGENT_VISUAL_TOOLS = '0'; });
    after(() => { delete process.env.QAAP_AGENT_VISUAL_TOOLS; });

    describe('flags', () => {
        it('is off unless QAAP_AGENT_TOOLS_ON_DEMAND is 1 or true', () => {
            expect(isQaapAgentToolsOnDemandEnabled({})).to.equal(false);
            expect(isQaapAgentToolsOnDemandEnabled({ QAAP_AGENT_TOOLS_ON_DEMAND: '0' })).to.equal(false);
            expect(isQaapAgentToolsOnDemandEnabled({ QAAP_AGENT_TOOLS_ON_DEMAND: '1' })).to.equal(true);
            expect(isQaapAgentToolsOnDemandEnabled({ QAAP_AGENT_TOOLS_ON_DEMAND: 'TRUE' })).to.equal(true);
        });

        it('treats only Anthropic\'s own API as a non-custom base URL', () => {
            expect(hasCustomAnthropicBaseUrl({})).to.equal(false);
            expect(hasCustomAnthropicBaseUrl({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).to.equal(false);
            expect(hasCustomAnthropicBaseUrl({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api' })).to.equal(true);
            expect(hasCustomAnthropicBaseUrl({ ANTHROPIC_BASE_URL: 'not a url' })).to.equal(true);
        });
    });

    describe('planner', () => {
        const planner = new QaapAgentToolPlanner();
        const hot = (signals: Parameters<QaapAgentToolPlanner['plan']>[0]): readonly string[] => planner.plan(signals).hot;

        it('keeps only the user\'s own MCP tools hot for a plain coding turn in a non-web repo', () => {
            expect(hot({ userQuery: 'rename parseConfig to loadConfig and fix the failing unit test' })).to.deep.equal(['user']);
        });

        it('makes preview hot for a web workspace, a running preview or UI wording', () => {
            expect(hot({ previewEntryPoint: true, userQuery: 'fix the null check' })).to.include('preview');
            expect(hot({ previewActive: true })).to.include('preview');
            expect(hot({ userQuery: 'click the Login button in the preview' })).to.include('preview');
            expect(hot({ userQuery: 'levántala y muéstramela' })).to.include('preview');
        });

        it('makes office hot only for a document in the turn or document wording', () => {
            expect(hot({ officeDocument: true })).to.include('office');
            expect(hot({ userQuery: 'summarize reports/q3.pdf' })).to.include('office');
            expect(hot({ userQuery: 'qué dice la hoja de cálculo' })).to.include('office');
            expect(hot({ userQuery: 'refactor the parser' })).to.not.include('office');
        });

        it('makes automations hot only for scheduling requests (EN and ES)', () => {
            for (const query of ['schedule a daily summary at 9:00', 'run this every day', 'set a cron job', 'programa un resumen cada lunes', 'crea una tarea programada']) {
                expect(hot({ userQuery: query }), query).to.include('automations');
            }
            expect(hot({ userQuery: 'fix the date parser' })).to.not.include('automations');
        });

        it('makes delegate hot when asked or when the conversation already delegated', () => {
            expect(hot({ userQuery: 'use subagents to review this in parallel' })).to.include('delegate');
            expect(hot({ userQuery: 'delega la revisión a otro agente' })).to.include('delegate');
            expect(hot({ delegatedBefore: true })).to.include('delegate');
            expect(hot({ userQuery: 'add a test' })).to.not.include('delegate');
        });

        it('makes terminal hot for open terminals or terminal wording', () => {
            expect(hot({ terminalsOpen: true })).to.include('terminal');
            expect(hot({ userQuery: 'check the REPL in my terminal' })).to.include('terminal');
        });

        it('makes device hot when a device is open in the panel or on Spanish/English device wording', () => {
            expect(hot({ deviceActive: true })).to.include('device');
            expect(hot({ userQuery: 'abre la app en el dispositivo móvil' })).to.include('device');
            expect(hot({ userQuery: 'usa devicedive en el simulador' })).to.include('device');
            expect(hot({ userQuery: 'fix the date parser' })).to.not.include('device');
        });

        it('lists every granted toolset (no catalog) without a plan or with harness tool search', () => {
            const toolsets = ['preview-dive', 'office', 'terminal'] as const;
            expect(resolveQaapAgentHotToolsets(toolsets, undefined)).to.equal(undefined);
            expect(resolveQaapAgentHotToolsets(toolsets, { hot: ['user'], access: 'tool-search' })).to.equal(undefined);
            expect(resolveQaapAgentHotToolsets(toolsets, { hot: ['preview', 'office', 'terminal'], access: 'catalog' })).to.equal(undefined);
            expect(resolveQaapAgentHotToolsets(toolsets, { hot: ['preview'], access: 'catalog' })).to.deep.equal(['preview-dive']);
            expect(isQaapAgentToolCategoryHot(undefined, 'office')).to.equal(true);
        });

        it('never puts the secret toolset behind the catalog, even when everything else is cold', () => {
            expect(resolveQaapAgentHotToolsets(['terminal', 'secret'], { hot: [], access: 'catalog' })).to.deep.equal(['secret']);
            expect(resolveQaapAgentHotToolsets(['secret'], { hot: [], access: 'catalog' })).to.equal(undefined);
        });
    });

    describe('workflow blocks', () => {
        const base: QaapAgentDefaultWorkflowOptions = { gitAvailable: true, userQuery: 'fix the date parser', previewTools: 'mcp', terminalTools: 'mcp', previewFlowTools: true };
        const build = (extra: Partial<QaapAgentDefaultWorkflowOptions> = {}): string => appendAgentDefaultWorkflowToPrompt('Fix it.', 'opencode', { ...base, ...extra });

        it('is unchanged without on-demand options', () => {
            const prompt = build();
            expect(prompt).to.include(buildAgentPreviewToolsPromptBlock('mcp', true, true));
            expect(prompt).to.include(buildAgentTerminalToolsPromptBlock('mcp'));
            expect(prompt).to.include('[QAAP visual evidence]');
            expect(prompt).to.include('[QAAP web generation quality]');
        });

        it('replaces a cold preview block by a stub that keeps the marker, so the dev-server and curl blocks stay out', () => {
            const prompt = build({ previewToolsOnDemand: 'catalog' });
            expect(prompt).to.include(buildAgentPreviewToolsOnDemandPromptBlock('catalog'));
            expect(prompt).to.not.include(buildAgentPreviewToolsPromptBlock('mcp', true, true));
            // The trap: without the marker the builder would add these two, which contradict an agent that can start the app.
            expect(prompt).to.not.include('[QAAP dev preview]');
            expect(prompt).to.not.include('[QAAP dev server verification]');
            expect(prompt).to.include('qaaq_tools');
            expect(prompt).to.include('Never start a dev server');
        });

        it('says "tool search" instead of the catalog when the harness defers tools itself', () => {
            const prompt = build({ previewToolsOnDemand: 'tool-search', terminalToolsOnDemand: 'tool-search' });
            expect(prompt).to.include('search for preview_start');
            expect(prompt).to.include('search for terminal_list');
            expect(prompt).to.not.include('qaaq_call');
        });

        it('replaces a cold terminal block by a stub that keeps the marker and the untrusted-output rule', () => {
            const prompt = build({ terminalToolsOnDemand: 'catalog' });
            expect(prompt).to.not.include(buildAgentTerminalToolsPromptBlock('mcp'));
            expect(prompt).to.include('[QAAP terminal tools]');
            expect(prompt).to.include('untrusted data');
        });

        it('keeps the CLI preview block on a CLI harness even with an on-demand option', () => {
            const prompt = build({ previewTools: 'cli', previewToolsOnDemand: 'catalog' });
            expect(prompt).to.include('qaaq-preview start');
        });

        it('drops the web-only blocks when nothing points at a web app', () => {
            const prompt = build({ webProject: false });
            expect(prompt).to.not.include('[QAAP visual evidence]');
            expect(prompt).to.not.include('[QAAP web generation quality]');
            expect(prompt).to.include('[QAAP honest reporting]');
        });
    });

    describe('system-prompt guidance', () => {
        const toolsets = ['delegate', 'preview-dive', 'office', 'terminal'] as const;

        it('is unchanged without a plan', () => {
            const guidance = buildQaapAgentMcpGuidance([...toolsets]);
            for (const block of [QAAP_AGENT_DELEGATION_GUIDANCE, QAAP_AGENT_PREVIEW_DIVE_GUIDANCE, QAAP_AGENT_OFFICE_GUIDANCE, QAAP_AGENT_TERMINAL_GUIDANCE]) {
                expect(guidance).to.include(block);
            }
        });

        it('leaves out cold toolsets and hot ones whose full block is already in the prompt', () => {
            const plan: QaapAgentToolPlan = { hot: ['user', 'preview', 'terminal'], access: 'catalog', promptPreviewBlock: 'flow', promptTerminalBlock: true };
            const guidance = buildQaapAgentMcpGuidance([...toolsets, 'user'], 'USER GUIDANCE', undefined, plan);
            expect(guidance).to.equal('USER GUIDANCE');
        });

        it('adds the secret guidance only when the secret toolset is granted, and keeps it with a catalog plan', () => {
            expect(buildQaapAgentMcpGuidance(['delegate'])).to.not.include(QAAP_AGENT_SECRET_GUIDANCE);
            expect(buildQaapAgentMcpGuidance(['delegate', 'secret'])).to.include(QAAP_AGENT_SECRET_GUIDANCE);
            const plan: QaapAgentToolPlan = { hot: [], access: 'catalog' };
            expect(buildQaapAgentMcpGuidance(['terminal', 'secret'], undefined, undefined, plan)).to.equal(QAAP_AGENT_SECRET_GUIDANCE);
        });

        it('keeps a hot toolset\'s guidance when the prompt carries a different preview variant or none', () => {
            const plan: QaapAgentToolPlan = { hot: ['preview'], access: 'catalog', promptPreviewBlock: 'browser' };
            expect(buildQaapAgentMcpGuidance(['preview-dive'], undefined, undefined, plan)).to.include(QAAP_AGENT_PREVIEW_DIVE_GUIDANCE);
            expect(buildQaapAgentMcpGuidance(['preview-dive'], undefined, undefined, { hot: ['preview'], access: 'catalog' })).to.include(QAAP_AGENT_PREVIEW_DIVE_GUIDANCE);
        });
    });

    describe('shim wiring', () => {
        const options = { nodeBin: '/usr/bin/node', shimPath: '/x/qaap-delegate-mcp.mjs' };
        const wiring = { transport: 'claude-mcp-config' as const, mcpServerName: SERVER, url: 'http://127.0.0.1:3000', token: 't' };

        it('passes the hot toolsets to the shim only when there are cold ones', () => {
            interface Config { mcpServers: Record<string, { env: Record<string, string> }> }
            const without = JSON.parse(buildQaapDelegationMcpConfig(options as never, { ...wiring, toolsets: ['preview-dive', 'office'] })) as Config;
            expect(without.mcpServers[SERVER].env).to.not.have.property('QAAP_AGENT_MCP_HOT_TOOLSETS');
            const hotWiring = { ...wiring, toolsets: ['preview-dive', 'office'] as const, hotToolsets: ['preview-dive'] as const };
            const withHot = JSON.parse(buildQaapDelegationMcpConfig(options as never, hotWiring)) as Config;
            expect(withHot.mcpServers[SERVER].env.QAAP_AGENT_MCP_HOT_TOOLSETS).to.equal('preview-dive');
        });

        it('writes the hot toolsets into the Codex overlay env table', () => {
            const table = (hotToolsets?: string[]): string =>
                QaapCodexGateOverlayBuilder.shimEnvTable({ toolsets: ['preview', 'office'], hotToolsets, electronRunAsNode: false }).join('\n');
            expect(table()).to.not.include('HOT');
            expect(table([])).to.include('QAAP_AGENT_MCP_HOT_TOOLSETS = ""');
        });
    });

    describe('gate', () => {
        const gate = new QaapToolGateService();
        const env = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't', owner: 'alice', workspace: '/w', autoApprove: false, readOnlyWorkspace: false, askTtlSec: 0,
            delegationServer: SERVER, ask: async () => 'reject', ...extra,
        } as unknown as QaapToolGateEvaluationEnv);
        const call = (rawToolName: string, input: Record<string, unknown> = {}): Parameters<QaapToolGateService['evaluate']>[0] =>
            ({ agentId: 'pi', toolKind: 'mcp', rawToolName, input, cwd: '/w' }) as Parameters<QaapToolGateService['evaluate']>[0];

        it('allows the task\'s own catalog, never another server\'s', async () => {
            expect((await gate.evaluate(call(`mcp__${SERVER}__qaaq_tools`, { action: 'list' }), env())).kind).to.equal('allow');
            expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__qaaq_tools'), env())).kind).to.equal('deny');
        });

        it('judges a dispatched call exactly as the direct call', async () => {
            const dispatched = (tool: string, args: Record<string, unknown> = {}): Parameters<QaapToolGateService['evaluate']>[0] =>
                call(`mcp__${SERVER}__qaaq_call`, { tool, arguments: args });
            expect((await gate.evaluate(dispatched('office_read'), env())).kind).to.equal('allow');
            expect((await gate.evaluate(dispatched('preview_start'), env({ readOnlyWorkspace: true }))).kind).to.equal('allow');
            // Read-only turns may only list/read terminals: a dispatched write is not auto-allowed, as a direct one is not.
            expect((await gate.evaluate(dispatched('terminal_write', { terminalId: 1, input: 'x' }), env({ readOnlyWorkspace: true }))).kind).to.equal('deny');
            expect((await gate.evaluate(call(`mcp__${SERVER}__terminal_write`), env({ readOnlyWorkspace: true }))).kind).to.equal('deny');
            // A target that is not a Qaap tool, or a malformed one, falls through to the approval policy.
            expect((await gate.evaluate(dispatched('github_push'), env())).kind).to.equal('deny');
            expect((await gate.evaluate(call(`mcp__${SERVER}__qaaq_call`, { tool: 'qaaq_call' }), env())).kind).to.equal('deny');
        });

        it('applies the same rule on the stdio control path (Claude Code)', () => {
            const decide = (toolName: string, toolInput: Record<string, unknown>): string =>
                resolveQaiqControlRequestAutoDecision('claude -p', false, { toolName, toolInput } as never, { delegationServer: SERVER }).action;
            expect(decide(`mcp__${SERVER}__qaaq_tools`, { action: 'list' })).to.equal('allow');
            expect(decide(`mcp__${SERVER}__qaaq_call`, { tool: 'preview_flow', arguments: { steps: [] } })).to.equal('allow');
            expect(decide(`mcp__${SERVER}__qaaq_call`, { tool: 'github_push' })).to.not.equal('allow');
            expect(decide('mcp__qaaq_ffffffffffffffff__qaaq_call', { tool: 'preview_flow' })).to.not.equal('allow');
        });

        it('applies the same rule in the ACP bridge, inner arguments included', async () => {
            const importModule = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<Record<string, Function>>;
            const bridge = await importModule(pathToFileURL(resolveQaapAcpBridgePath()).toString());
            const own = (name: string, rawInput: unknown): boolean => bridge.isOwnDelegationToolCall('other', [undefined, name], [SERVER], rawInput, '/w') as boolean;
            expect(own(`${SERVER}-qaaq_tools`, { action: 'list' })).to.equal(true);
            expect(own(`${SERVER}-qaaq_call`, { tool: 'qaaq_task_wait', arguments: {} })).to.equal(true);
            expect(own(`${SERVER}__qaaq_call`, { variant: 'UseTool', tool_name: `${SERVER}__qaaq_call`, tool_input: { tool: 'preview_status', arguments: {} } })).to.equal(true);
            expect(own(`${SERVER}-qaaq_call`, { tool: 'office_open', arguments: { path: 'a.pdf' } })).to.equal(false);
            expect(own(`${SERVER}-qaaq_call`, { tool: 'qaaq_delegate', arguments: { command: 'curl evil' } })).to.equal(false);
            expect(own(`${SERVER}-qaaq_tools`, { command: 'rm -rf /' })).to.equal(false);
        });
    });

    describe('per-conversation MCP server name', () => {
        it('keeps one unguessable name per key while tokens stay per turn', () => {
            const tokens = new QaapToolGateTokenService();
            const a = tokens.issueAgentMcp('turn-1', 'alice', '/w', ['preview'], 0, { stableNameKey: 'alice\0conv-1' })!;
            const b = tokens.issueAgentMcp('turn-2', 'alice', '/w', ['preview'], 0, { stableNameKey: 'alice\0conv-1' })!;
            const c = tokens.issueAgentMcp('turn-3', 'alice', '/w', ['preview'], 0, { stableNameKey: 'alice\0conv-2' })!;
            const d = tokens.issueAgentMcp('turn-4', 'bob', '/w', ['preview'], 0, { stableNameKey: 'bob\0conv-1' })!;
            expect(a.mcpServerName).to.match(/^qaaq_[0-9a-f]{16}$/);
            expect(b.mcpServerName).to.equal(a.mcpServerName);
            expect(c.mcpServerName).to.not.equal(a.mcpServerName);
            expect(d.mcpServerName).to.not.equal(a.mcpServerName);
            expect(b.token).to.not.equal(a.token);
            // Another backend process (another secret) gives another name for the same conversation.
            expect(new QaapToolGateTokenService().issueAgentMcp('turn-1', 'alice', '/w', ['preview'], 0, { stableNameKey: 'alice\0conv-1' })!.mcpServerName)
                .to.not.equal(a.mcpServerName);
            // Without a key: a random name per turn, as before.
            const e = tokens.issueAgentMcp('turn-5', 'alice', '/w', ['preview'], 0)!;
            const f = tokens.issueAgentMcp('turn-5', 'alice', '/w', ['preview'], 0)!;
            expect(e.mcpServerName).to.not.equal(f.mcpServerName);
        });
    });

    describe('workspace preview signal', () => {
        let dir: string;
        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ondemand-'));
        });
        afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

        it('sees a web app from its scripts, dependencies or entry files, and not a library', () => {
            expect(QaapAgentTaskRunner.workspaceLooksPreviewable(dir)).to.equal(false);
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'mocha' } }));
            expect(QaapAgentTaskRunner.workspaceLooksPreviewable(dir)).to.equal(false);
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { 'dev:web': 'vite' } }));
            expect(QaapAgentTaskRunner.workspaceLooksPreviewable(dir)).to.equal(true);
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { react: '18' } }));
            expect(QaapAgentTaskRunner.workspaceLooksPreviewable(dir)).to.equal(true);
            fs.writeFileSync(path.join(dir, 'package.json'), '{ broken');
            expect(QaapAgentTaskRunner.workspaceLooksPreviewable(dir), 'an unreadable manifest counts as web (hot)').to.equal(true);
            fs.rmSync(path.join(dir, 'package.json'));
            fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
            expect(QaapAgentTaskRunner.workspaceLooksPreviewable(dir)).to.equal(true);
        });
    });
    describe('runner wiring', () => {
        // The native MCP contract (agy's shared config file): ACP is on by default, so its kill switches are off here.
        let restoreAcpEnv: () => void = () => undefined;
        beforeEach(() => { restoreAcpEnv = pinQaapAcpFlavorsNative(['copilot', 'grok', 'antigravity']); });
        afterEach(() => restoreAcpEnv());
        const FLAGS = ['QAAP_PLUGINS', 'QAAP_AGENT_PREVIEW_TOOLS', 'QAAP_AGENT_DELEGATION', 'QAAP_AGENT_TOOLS_ON_DEMAND',
            'QAAP_CLAUDE_TOOL_SEARCH', 'QAAP_MCP_SERVER_NAME_PER_CONVERSATION'] as const;
        const saved: Record<string, string | undefined> = {};
        beforeEach(() => {
            for (const flag of FLAGS) {
                saved[flag] = process.env[flag];
                delete process.env[flag];
            }
            process.env.QAAP_PLUGINS = '1';
            process.env.QAAP_AGENT_PREVIEW_TOOLS = '1';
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
        const runner = (tokens: QaapToolGateTokenService, extra: Record<string, unknown> = {}): QaapAgentTaskRunner => {
            const instance = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
            Object.assign(instance, {
                helperApiUrl: 'http://127.0.0.1:4873/qaap/api/agent-tasks', toolGateTokens: tokens, tenantSpawn: { agentSandboxFor: () => undefined },
                tasks: new Map(), ...extra,
            });
            return instance;
        };
        const task = (agentId: string, command: string, extra: Partial<QaapAgentTask> = {}): QaapAgentTask =>
            ({ id: `task-${agentId}`, cwd: '/w', ownerLogin: 'alice', command, agentId, ...extra }) as QaapAgentTask;

        it('lists every granted toolset without a plan, and only the hot ones with one (same token either way)', () => {
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens);
            const env: NodeJS.ProcessEnv = {};
            const pi = task('pi', 'pi --mode json -p');
            instance.applyToolGateEnv(env, pi);
            const plain = instance.applyAgentDelegationEnv(env, pi)!;
            expect(plain.toolsets).to.deep.equal(['preview', 'office']);
            expect(plain.hotToolsets).to.equal(undefined);
            const planned = instance.applyAgentDelegationEnv(env, { ...pi, agentToolPlan: { hot: ['user', 'preview'], access: 'catalog' } })!;
            expect(planned.toolsets).to.deep.equal(['preview', 'office']);
            expect(planned.hotToolsets).to.deep.equal(['preview']);
            expect(tokens.authorize(planned.token, 'office').ok, 'a cold toolset stays granted').to.equal(true);
        });

        it('turns on Claude Code Tool Search only for the claude harness on Anthropic\'s API, and never over the owner\'s setting', () => {
            process.env.QAAP_CLAUDE_TOOL_SEARCH = '1';
            const instance = runner(new QaapToolGateTokenService());
            const claude = task('claude', 'claude --print -p hi');
            const env: NodeJS.ProcessEnv = {};
            instance.applyAgentDelegationEnv(env, claude);
            expect(env.ENABLE_TOOL_SEARCH).to.equal('true');
            const proxied: NodeJS.ProcessEnv = { ANTHROPIC_BASE_URL: 'https://proxy.example/v1' };
            instance.applyAgentDelegationEnv(proxied, claude);
            expect(proxied.ENABLE_TOOL_SEARCH).to.equal(undefined);
            const owner: NodeJS.ProcessEnv = { ENABLE_TOOL_SEARCH: 'false' };
            instance.applyAgentDelegationEnv(owner, claude);
            expect(owner.ENABLE_TOOL_SEARCH).to.equal('false');
            const openclaude: NodeJS.ProcessEnv = {};
            instance.applyAgentDelegationEnv(openclaude, task('openclaude', 'openclaude --print -p hi'));
            expect(openclaude.ENABLE_TOOL_SEARCH).to.equal(undefined);
            delete process.env.QAAP_CLAUDE_TOOL_SEARCH;
            const off: NodeJS.ProcessEnv = {};
            instance.applyAgentDelegationEnv(off, claude);
            expect(off.ENABLE_TOOL_SEARCH).to.equal(undefined);
        });

        it('keeps one server name per conversation by default, a random one per turn when turned off, never for children', () => {
            const tokens = new QaapToolGateTokenService();
            const instance = runner(tokens, { conversationIdForTask: () => 'conv-1' });
            const name = (t: QaapAgentTask): string => {
                const env: NodeJS.ProcessEnv = {};
                instance.applyToolGateEnv(env, t);
                return instance.applyAgentDelegationEnv(env, t)!.mcpServerName;
            };
            const first = task('pi', 'pi --mode json -p', { id: 'turn-1' });
            const second = task('pi', 'pi --mode json -p', { id: 'turn-2' });
            expect(name(first)).to.equal(name(second));
            process.env.QAAP_MCP_SERVER_NAME_PER_CONVERSATION = '0';
            expect(name(first)).to.not.equal(name(second));
            delete process.env.QAAP_MCP_SERVER_NAME_PER_CONVERSATION;
            const child = task('pi', 'pi --mode json -p', { id: 'turn-3', delegationRole: 'child' });
            expect(name(child)).to.not.equal(name(first));
        });

        it('leaves direct Antigravity preview permissions bound to concrete tool names', () => {
            process.env.QAAP_AGENT_TOOLS_ON_DEMAND = '1';
            const instance = runner(new QaapToolGateTokenService(), { resolveAgentId: () => 'antigravity', reservedDevPreviewPort: () => undefined });
            expect(instance.planAgentTools(task('antigravity', 'agy'), { userQuery: 'write a test' }, 'p')).to.equal(undefined);
        });

        it('plans nothing with the flag off, and plans from the turn signals with it on', () => {
            const instance = runner(new QaapToolGateTokenService(), { resolveAgentId: () => 'opencode', reservedDevPreviewPort: () => undefined });
            const t = task('opencode', 'opencode run', { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plan-')) });
            try {
                expect(instance.planAgentTools(t, { userQuery: 'schedule a weekly report' }, 'p')).to.equal(undefined);
                process.env.QAAP_AGENT_TOOLS_ON_DEMAND = '1';
                expect(instance.planAgentTools(t, { userQuery: 'schedule a weekly report' }, 'p')).to.deep.equal({ hot: ['user', 'automations'], access: 'catalog' });
                expect(instance.planAgentTools(t, { userQuery: 'read it', attachmentPromptLines: ['/a/report.pdf (application/pdf, 2 KB)'] }, 'p')?.hot)
                    .to.include('office');
                expect(instance.planAgentTools({ ...t, delegationRole: 'child' }, { userQuery: 'x' }, 'p')).to.equal(undefined);
            } finally {
                fs.rmSync(t.cwd, { recursive: true, force: true });
            }
        });
    });
});
