// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { QAAP_BROWSER_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-browser-plugin';
import type { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import {
    QaapAgentPreviewError,
    type QaapAgentPreviewConsoleResult,
    type QaapAgentPreviewEvaluateResult,
    type QaapAgentPreviewSnapshotResult,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import {
    appendAgentDefaultWorkflowToPrompt,
    buildAgentPreviewToolsPromptBlock,
} from '../common/qaap-agent-default-workflow';
import { buildQaapAgentMcpGuidance } from './qaap-agent-delegation-launch';
import { QaapAgentPreviewService, type QaapAgentPreviewCaller } from './qaap-agent-preview-service';
import {
    QaapBrowserDriverRegistry,
    type QaapBrowserDriver,
    type QaapBrowserDriverTarget,
} from './qaap-browser-driver';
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

    it('lets a future higher-priority driver plugin (e.g. Freefall) take over when enabled', () => {
        const builtin = stubDriver({ id: 'qaaq-browser', pluginId: QAAP_BROWSER_PLUGIN_ID, defaultEnabled: true, priority: 0 });
        const freefall = stubDriver({ id: 'freefall', pluginId: 'freefall@community', defaultEnabled: false, priority: 10 });
        const states = new Map<string, boolean>([
            ['alice:freefall@community', true],
            ['charlie:' + QAAP_BROWSER_PLUGIN_ID, false],
            ['charlie:freefall@community', true],
        ]);
        const registry = makeRegistry([builtin, freefall], states);

        // Default user gets built-in Qaaq Browser.
        expect(registry.resolveForOwner('bob')?.id).to.equal('qaaq-browser');
        // User who enabled Freefall gets Freefall (higher priority), even if built-in is still on or turned off.
        expect(registry.resolveForOwner('alice')?.id).to.equal('freefall');
        expect(registry.resolveForOwner('charlie')?.id).to.equal('freefall');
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
});
