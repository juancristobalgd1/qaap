// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { QAAP_BROWSER_PLUGIN_ID, QAAP_DIVE_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-browser-plugin';
import type { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import {
    QaapAgentPreviewError,
    parseQaapPreviewFlowRequest,
    type QaapAgentPreviewConsoleResult,
    type QaapAgentPreviewEvaluateResult,
    type QaapAgentPreviewFlowResult,
    type QaapAgentPreviewSnapshotResult,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import {
    appendAgentDefaultWorkflowToPrompt,
    buildAgentPreviewToolsPromptBlock,
} from '../common/qaap-agent-default-workflow';
import { buildQaapAcpDelegationMcpServers } from './harness/acp/qaap-acp-bridge-launch';
import {
    QAAP_AGENT_PREVIEW_DIVE_GUIDANCE,
    buildQaapAgentMcpGuidance,
    buildQaapDelegationMcpConfig,
    buildQaapDelegationPiConfig,
    buildQaapGrokConfigToml,
    withQaapDelegationOpencodeMcp,
} from './qaap-agent-delegation-launch';
import { QaapAgentPreviewService, type QaapAgentPreviewCaller } from './qaap-agent-preview-service';
import {
    QaapBrowserDriverRegistry,
    type QaapBrowserDriver,
    type QaapBrowserDriverTarget,
} from './qaap-browser-driver';
import { QaapCodexGateOverlayBuilder } from './qaap-codex-gate-overlay';
import { QaapDiveBrowserDriver } from './qaap-dive-browser-driver';
import { QaapHeadlessVisualCaptureService } from './qaap-headless-visual-capture';
import { importQaapDelegateShim } from './test/qaap-delegate-mcp-client';

function stubDriver(options: {
    id: string;
    pluginId: string;
    defaultEnabled?: boolean;
    priority?: number;
    available?: boolean;
    calls?: string[];
}): QaapBrowserDriver {
    const record = (op: string): void => {
        options.calls?.push(`${options.id}:${op}`);
    };
    const emptySnapshot = (): QaapAgentPreviewSnapshotResult => ({
        url: 'http://127.0.0.1:3000/',
        title: options.id,
        readiness: 'render_ready',
        summary: options.id,
        issues: [],
        elements: [],
        text: '',
        note: 'test',
    });
    const emptyEval = (): QaapAgentPreviewEvaluateResult => ({
        url: 'http://127.0.0.1:3000/',
        value: options.id,
        errors: [],
        note: 'test',
    });
    const emptyConsole = (): QaapAgentPreviewConsoleResult => ({
        entries: [],
        totalBuffered: 0,
        note: 'test',
    });
    return {
        id: options.id,
        pluginId: options.pluginId,
        defaultEnabled: options.defaultEnabled,
        priority: options.priority,
        isAvailable: () => options.available ?? true,
        snapshot: async (_target: QaapBrowserDriverTarget) => {
            record('snapshot');
            return emptySnapshot();
        },
        navigate: async (_target: QaapBrowserDriverTarget) => {
            record('navigate');
            return emptySnapshot();
        },
        interact: async (_target: QaapBrowserDriverTarget) => {
            record('interact');
            return emptySnapshot();
        },
        evaluate: async (_target: QaapBrowserDriverTarget) => {
            record('evaluate');
            return emptyEval();
        },
        console: async () => {
            record('console');
            return emptyConsole();
        },
    };
}

function makeRegistry(
    drivers: readonly QaapBrowserDriver[],
    states: ReadonlyMap<string, boolean>,
): QaapBrowserDriverRegistry {
    const provider = { getContributions: () => [...drivers] } as ContributionProvider<QaapBrowserDriver>;
    const plugins = {
        isPluginEnabled: (owner: string | undefined, pluginId: string, defaultWhenUninstalled = false) => {
            const key = `${owner ?? ''}:${pluginId}`;
            return states.has(key) ? states.get(key)! : defaultWhenUninstalled;
        },
    } as unknown as QaapInstalledPluginsReader;
    const registry = new QaapBrowserDriverRegistry();
    Object.assign(registry, { driverContributions: provider, plugins });
    return registry;
}

describe('QaapBrowserDriverRegistry and browser plugin gating', () => {

    it('enables the built-in Qaaq Browser driver by default and allows disabling per user', () => {
        const builtin = stubDriver({ id: 'qaaq-browser', pluginId: QAAP_BROWSER_PLUGIN_ID, defaultEnabled: true, priority: 0 });
        const states = new Map<string, boolean>([
            ['alice:' + QAAP_BROWSER_PLUGIN_ID, false],
        ]);
        const registry = makeRegistry([builtin], states);

        expect(registry.hasActiveDriver('bob')).to.equal(true);
        expect(registry.resolveForOwner('bob')?.id).to.equal('qaaq-browser');

        expect(registry.hasActiveDriver('alice')).to.equal(false);
        expect(registry.resolveForOwner('alice')).to.equal(undefined);
    });

    it('lets a higher-priority driver plugin (QaaqDive) take over when enabled', () => {
        const builtin = stubDriver({ id: 'qaaq-browser', pluginId: QAAP_BROWSER_PLUGIN_ID, defaultEnabled: true, priority: 0 });
        const dive = new QaapDiveBrowserDriver();
        const states = new Map<string, boolean>([
            ['alice:' + QAAP_DIVE_PLUGIN_ID, true],
            ['charlie:' + QAAP_BROWSER_PLUGIN_ID, false],
            ['charlie:' + QAAP_DIVE_PLUGIN_ID, true],
        ]);
        const registry = makeRegistry([builtin, dive], states);

        // Default user gets built-in Qaaq Browser (no flow support).
        expect(registry.resolveForOwner('bob')?.id).to.equal('qaaq-browser');
        expect(registry.supportsFlow('bob')).to.equal(false);
        // User who enabled QaaqDive gets QaaqDive (higher priority) with flow support, even if built-in is on or off.
        expect(registry.resolveForOwner('alice')?.id).to.equal('qaaqdive');
        expect(registry.supportsFlow('alice')).to.equal(true);
        expect(registry.usesBuiltinPreviewBrowserTools('alice')).to.equal(true);
        expect(registry.resolveForOwner('charlie')?.id).to.equal('qaaqdive');
        expect(registry.supportsFlow('charlie')).to.equal(true);
    });

    it('refuses agent browser ops when all browser driver plugins are disabled while keeping dev-server and user ops intact', async () => {
        const calls: string[] = [];
        const builtin = stubDriver({ id: 'qaaq-browser', pluginId: QAAP_BROWSER_PLUGIN_ID, defaultEnabled: true, calls });
        const states = new Map<string, boolean>([
            ['alice:' + QAAP_BROWSER_PLUGIN_ID, false],
        ]);
        const registry = makeRegistry([builtin], states);

        const service = new QaapAgentPreviewService();
        Object.assign(service, {
            browserDrivers: registry,
            registry: { records: () => [] },
        });

        const agentCaller: QaapAgentPreviewCaller = {
            ownerLogin: 'alice',
            conversationId: 'conv-1',
            cwd: '/tmp/repo',
            canControl: true,
            ownership: 'agent',
        };
        const userCaller: QaapAgentPreviewCaller = {
            ...agentCaller,
            ownership: 'user',
        };

        // Dev-server lifecycle (logs) still works even with browser driver disabled.
        expect(service.logs(agentCaller, {})).to.have.property('lines');

        // Agent browser-driving operations fail cleanly with `disabled`.
        let caught: unknown;
        try {
            await service.console(agentCaller, {});
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(QaapAgentPreviewError);
        expect((caught as QaapAgentPreviewError).code).to.equal('disabled');
        expect(calls).to.deep.equal([]);

        // Manual user-owned checks still fall back to the built-in driver without breaking Preview.
        const userConsole = await service.console(userCaller, {});
        expect(userConsole.entries).to.deep.equal([]);
        expect(calls).to.deep.equal(['qaaq-browser:console']);
    });

    it('exposes only dev-server lifecycle tools in the MCP shim for the preview-server toolset', async () => {
        const shim = await importQaapDelegateShim() as {
            createQaapDelegateServer: (options: Record<string, unknown>) => {
                handleMessage: (msg: Record<string, unknown>) => Promise<unknown>;
            };
        };
        const server = shim.createQaapDelegateServer({
            env: { QAAP_AGENT_MCP_TOOLSETS: 'preview-server' },
            write: () => undefined,
            log: () => undefined,
        });
        const listReply = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) as {
            result: { tools: Array<{ name: string }> };
        };
        const names = listReply.result.tools.map(t => t.name);
        expect(names).to.deep.equal([
            'preview_start',
            'preview_restart',
            'preview_status',
            'preview_logs',
            'preview_stop',
        ]);

        const callReply = await server.handleMessage({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'preview_snapshot', arguments: {} },
        }) as { error?: { code: number; message: string } };
        expect(callReply.error?.code).to.equal(-32602);
        expect(callReply.error?.message).to.include('preview_snapshot');
    });

    it('omits browser-driving prompt rules when previewBrowserTools is false while keeping dev-server rules', () => {
        const mcpGuidance = buildQaapAgentMcpGuidance(['preview-server']);
        expect(mcpGuidance).to.include('preview_start');
        expect(mcpGuidance).to.not.include('preview_snapshot');
        expect(mcpGuidance).to.not.include('preview_interact');

        const block = buildAgentPreviewToolsPromptBlock('mcp', false);
        expect(block).to.include('preview_start');
        expect(block).to.include('preview_logs');
        expect(block).to.not.include('preview_snapshot');
        expect(block).to.not.include('preview_navigate');

        const fullPrompt = appendAgentDefaultWorkflowToPrompt('Start the app', 'claude', {
            previewTools: 'mcp',
            previewBrowserTools: false,
        });
        expect(fullPrompt).to.include('preview_start');
        expect(fullPrompt).to.not.include('preview_snapshot');
        expect(fullPrompt).to.not.include('[QAAP visual verification]');
    });

    it('settles pending visual verification instead of hanging when all browser driver plugins are disabled', async () => {
        const builtin = stubDriver({ id: 'qaaq-browser', pluginId: QAAP_BROWSER_PLUGIN_ID, defaultEnabled: true });
        const states = new Map<string, boolean>([
            ['alice:' + QAAP_BROWSER_PLUGIN_ID, false],
        ]);
        const registry = makeRegistry([builtin], states);
        const settledCalls: Array<{ id: string; message: string; targetId?: string; retryable?: boolean }> = [];
        const store = {
            get: () => ({
                id: 'conv-visual-1',
                ownerLogin: 'alice',
                cwd: '/tmp/repo',
                status: 'idle',
                visualVerificationPending: true,
                messages: [
                    { id: 'u1', role: 'user', content: 'Update the UI', createdAt: 1 },
                    { id: 'a1', role: 'agent', content: 'Updated UI. [QAAP capture]', createdAt: 2 },
                ],
            }),
            recordVisualVerificationFailure: async (id: string, message: string, targetId?: string, retryable?: boolean) => {
                settledCalls.push({ id, message, targetId, retryable });
            },
        };
        const capture = new QaapHeadlessVisualCaptureService();
        Object.assign(capture, { store, browserDrivers: registry });
        await (capture as unknown as { captureConversation(id: string): Promise<void> }).captureConversation('conv-visual-1');
        expect(settledCalls).to.have.length(1);
        expect(settledCalls[0]).to.deep.include({
            id: 'conv-visual-1',
            targetId: 'a1',
            retryable: false,
        });
        expect(settledCalls[0].message).to.include('Qaaq Browser');
    });

    it('exposes preview_flow only for preview-dive, validates flow requests, and gates service.flow() behind QaaqDive', async () => {
        const shim = await importQaapDelegateShim() as {
            createQaapDelegateServer: (options: Record<string, unknown>) => {
                handleMessage: (msg: Record<string, unknown>) => Promise<unknown>;
            };
        };

        const standardServer = shim.createQaapDelegateServer({
            env: { QAAP_AGENT_MCP_TOOLSETS: 'preview' },
            write: () => undefined,
            log: () => undefined,
        });
        const standardList = await standardServer.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) as {
            result: { tools: Array<{ name: string }> };
        };
        expect(standardList.result.tools.map(t => t.name)).to.not.include('preview_flow');
        const standardCall = await standardServer.handleMessage({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'preview_flow', arguments: { steps: [{ op: 'click', target: 'Save' }] } },
        }) as { error?: { code: number; message: string } };
        expect(standardCall.error?.code).to.equal(-32602);

        const diveServer = shim.createQaapDelegateServer({
            env: { QAAP_AGENT_MCP_TOOLSETS: 'preview-dive' },
            write: () => undefined,
            log: () => undefined,
        });
        const diveList = await diveServer.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }) as {
            result: { tools: Array<{ name: string }> };
        };
        expect(diveList.result.tools.map(t => t.name)).to.include('preview_flow');
        expect(diveList.result.tools.map(t => t.name)).to.include('preview_interact');

        // Prompt guidance highlights QaaqDive preview_flow when enabled.
        const diveGuidance = buildQaapAgentMcpGuidance(['preview-dive']);
        expect(diveGuidance).to.include('preview_flow');
        expect(diveGuidance).to.include(QAAP_AGENT_PREVIEW_DIVE_GUIDANCE);
        expect(diveGuidance).not.to.include('exercise interactive flows with preview_navigate');
        expect(diveGuidance).to.include('preview_start');
        const workflowPrompt = appendAgentDefaultWorkflowToPrompt('Test the signup flow', 'claude', {
            previewTools: 'mcp',
            previewBrowserTools: true,
            previewFlowTools: true,
        });
        expect(workflowPrompt).to.include('preview_flow');

        // Flow parser validates steps and rejects malformed payloads.
        const validFlow = parseQaapPreviewFlowRequest({
            steps: [
                { op: 'goto', path: '/login' },
                { op: 'fill', target: 'Email', value: 'demo@qaap.dev' },
                { op: 'click', target: 'Sign in' },
                { op: 'assert', text: 'Welcome', urlIncludes: '/dashboard' },
            ],
            fast: true,
        });
        expect(validFlow.ok).to.equal(true);
        expect(parseQaapPreviewFlowRequest({ steps: [] }).ok).to.equal(false);
        expect(parseQaapPreviewFlowRequest({ steps: [{ op: 'goto', path: 'https://evil.example' }] }).ok).to.equal(false);
        expect(parseQaapPreviewFlowRequest({ steps: [{ op: 'click' }] }).ok).to.equal(false);
        expect(parseQaapPreviewFlowRequest({ steps: [{ op: 'assert' }] }).ok).to.equal(false);

        // Service gates `flow()` unless an active driver supports flow (`supportsFlow: true`).
        const nonFlowDriver = stubDriver({ id: 'no-flow-browser', pluginId: QAAP_BROWSER_PLUGIN_ID, defaultEnabled: true, priority: 0 });
        const dive = new QaapDiveBrowserDriver();
        const flowCalls: unknown[] = [];
        const stubFlowResult: QaapAgentPreviewFlowResult = {
            ok: true,
            completedSteps: 1,
            totalSteps: 1,
            durationMs: 42,
            url: 'http://127.0.0.1:3000/dashboard',
            readiness: 'render_ready',
            steps: [{ index: 0, op: 'click', ok: true, ms: 42, matched: 'Sign in' }],
            issues: [],
            note: 'test',
        };
        Object.assign(dive, {
            inspector: {
                flow: async (_key: string, _base: string, req: unknown) => {
                    flowCalls.push(req);
                    return stubFlowResult;
                },
            },
        });
        const states = new Map<string, boolean>([
            ['alice:' + QAAP_BROWSER_PLUGIN_ID, false],
            ['alice:' + QAAP_DIVE_PLUGIN_ID, true],
        ]);
        const registry = makeRegistry([nonFlowDriver, dive], states);

        const service = new QaapAgentPreviewService();
        Object.assign(service, {
            browserDrivers: registry,
            requireReadyPreviewForBrowser: async () => ({
                entry: {
                    key: 'k1',
                    ownerLogin: 'alice',
                    ownership: 'agent',
                    port: 3000,
                    httpStatus: 200,
                    identity: { previewId: 'prev-1' },
                },
                baseUrl: 'http://127.0.0.1:3000/',
            }),
            publicUrlFor: () => undefined,
        });

        const bobCaller: QaapAgentPreviewCaller = {
            ownerLogin: 'bob',
            conversationId: 'conv-1',
            cwd: '/tmp/repo',
            canControl: true,
            ownership: 'agent',
        };
        let bobErr: unknown;
        try {
            await service.flow(bobCaller, { steps: [{ op: 'click', target: 'Sign in' }] });
        } catch (error) {
            bobErr = error;
        }
        expect(bobErr).to.be.instanceOf(QaapAgentPreviewError);
        expect((bobErr as QaapAgentPreviewError).code).to.equal('disabled');
        expect((bobErr as QaapAgentPreviewError).message).to.include('QaaqDive');

        const aliceResult = await service.flow(
            { ...bobCaller, ownerLogin: 'alice' },
            { steps: [{ op: 'click', target: 'Sign in' }] },
        );
        expect(aliceResult.ok).to.equal(true);
        expect(flowCalls).to.have.length(1);

        let budget = 0;
        Object.assign(dive, { liveBroker: {
            hasClients: () => true,
            dispatchCommand: async (_owner: string, _command: unknown, timeoutMs: number) => {
                budget = timeoutMs;
                return { ok: true, result: stubFlowResult };
            },
        } });
        await service.flow({ ...bobCaller, ownerLogin: 'alice' }, {
            steps: [...Array.from({ length: 13 }, () => ({ op: 'wait' as const, waitMs: 5000 })), { op: 'click', target: 'Save' }],
        });
        expect(budget).to.be.greaterThan(65_000);
        expect(flowCalls).to.have.length(1);
    });

    it('wires optional external stdio MCP servers contributed by custom driver plugins across all harnesses', () => {
        const external = {
            name: 'custom-driver',
            command: '/usr/local/bin/custom-driver',
            args: ['mcp'],
            guidance: 'Use custom_driver_act for UI automation.',
        };
        const guidance = buildQaapAgentMcpGuidance(['preview-server'], undefined, [external]);
        expect(guidance).to.include('preview_start');
        expect(guidance).to.include('custom_driver_act');

        const mcpOptions = { nodeBin: '/usr/bin/node', shimPath: '/opt/shim.mjs', electronRunAsNode: false };
        const wiring = {
            mcpServerName: 'qaaq_test',
            url: 'http://127.0.0.1:4873',
            token: 'tok',
            toolsets: ['preview-server'] as const,
            externalMcpServers: [external],
        };
        const claudeConfig = JSON.parse(buildQaapDelegationMcpConfig(mcpOptions, wiring)) as { mcpServers: Record<string, unknown> };
        expect(claudeConfig.mcpServers['custom-driver']).to.deep.equal({
            type: 'stdio',
            command: external.command,
            args: ['mcp'],
        });

        const opencodeConfig = JSON.parse(withQaapDelegationOpencodeMcp(undefined, mcpOptions, wiring, '/tmp/tok')) as { mcp: Record<string, unknown> };
        expect(opencodeConfig.mcp['custom-driver']).to.deep.equal({ type: 'local', command: [external.command, 'mcp'], enabled: true });

        const piConfig = JSON.parse(buildQaapDelegationPiConfig(mcpOptions, wiring)) as {
            extraServers?: Array<{ serverName: string; config: { command: string; args: string[]; exposure: string } }>;
        };
        expect(piConfig.extraServers).to.deep.equal([{
            serverName: 'custom-driver',
            config: { command: external.command, args: ['mcp'], exposure: 'direct' },
        }]);

        const acpServers = JSON.parse(buildQaapAcpDelegationMcpServers(mcpOptions, wiring, '/tmp/tok')) as Array<{ name: string; command: string; args: string[] }>;
        expect(acpServers.find(server => server.name === 'custom-driver')).to.deep.equal({
            name: 'custom-driver',
            command: external.command,
            args: ['mcp'],
            env: [],
        });

        const grokToml = buildQaapGrokConfigToml('', mcpOptions, wiring, '/tmp/tok');
        expect(grokToml).to.include('[mcp_servers.custom-driver]');

        const codexToml = QaapCodexGateOverlayBuilder.renderConfigToml({
            cwd: '/tmp/repo',
            folderTrusted: true,
            hookStateKey: '/tmp/hooks.json:x',
            trustedHash: 'abc',
            sourceConfig: undefined,
            delegationMcp: {
                ...mcpOptions,
                serverName: 'qaaq_test',
                instructions: guidance,
                toolsets: ['preview-server'],
                externalMcpServers: [external],
            },
        });
        expect(codexToml).to.include('[mcp_servers.custom-driver]');
    });
});
