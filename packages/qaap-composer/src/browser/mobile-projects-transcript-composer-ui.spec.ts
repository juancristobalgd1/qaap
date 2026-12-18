// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentTaskAgentOption } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { buildAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsTranscriptComposerUi, type MobileProjectsTranscriptComposerHost } from './mobile-projects-transcript-composer-ui';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('MobileProjectsTranscriptComposerUi agent label', () => {

    useSuiteJSDOM();

    const project = { id: 'project', name: 'Project' } as MobileProjectEntry;

    /** Mirrors the conversation-row label: no agent and no default agent yet means @shell. */
    function createUi(
        backendAgents: QaapAgentTaskAgentOption[],
        summary: QaapAgentConversationSummaryDTO | undefined,
    ): MobileProjectsTranscriptComposerUi {
        const host = {
            transcriptComposerPinnedAgentId: undefined,
            transcriptComposerBackendAgents: backendAgents,
            transcriptComposerSummary: summary,
            projectsService: { getProjectCwd: () => '/workspace/project' },
            stickyComposerAgentsUi: {
                filterSelectableComposerAgents: (agents: QaapAgentTaskAgentOption[]) => agents.filter(a => a.available),
            },
            projectRowsUi: {
                resolveConversationAgentLabel: (s?: QaapAgentConversationSummaryDTO) =>
                    s?.agentId && s.agentId !== 'task' ? `@${s.agentId}` : '@shell',
            },
        } as unknown as MobileProjectsTranscriptComposerHost;
        return new MobileProjectsTranscriptComposerUi(host);
    }

    function labelFor(ui: MobileProjectsTranscriptComposerUi, summary: QaapAgentConversationSummaryDTO): string {
        return ui.resolveTranscriptComposerAgentLabel(ui.resolveTranscriptComposerPinnedAgentId(project, summary));
    }

    beforeEach(() => {
        window.localStorage.clear();
    });

    it('names the agent the idle Work Hub composer resolved, never @shell', () => {
        const idle = buildAgentsHubIdleConversationSummary('/workspace/project');
        const ui = createUi([{ id: 'opencode', label: 'OpenCode', available: true }], idle);
        expect(ui.resolveTranscriptComposerPinnedAgentId(project, idle)).to.equal('opencode');
        expect(labelFor(ui, idle)).to.equal('OpenCode');
    });

    it('shows a neutral label while the idle composer has no agent yet', () => {
        const idle = buildAgentsHubIdleConversationSummary('/workspace/project');
        expect(labelFor(createUi([], idle), idle)).to.equal('Agent');
        expect(labelFor(createUi([], undefined), idle)).to.equal('Agent');
    });

    it('keeps the label of a real conversation, including a shell one', () => {
        const shellRun = { ...buildAgentsHubIdleConversationSummary('/workspace/project'), id: 'c1', agentId: 'shell' };
        expect(labelFor(createUi([{ id: 'opencode', label: 'OpenCode', available: true }], shellRun), shellRun))
            .to.equal('@shell');
    });
});

describe('MobileProjectsTranscriptComposerUi catalog refresh', () => {

    useSuiteJSDOM();

    const project = { id: 'project', name: 'Project' } as MobileProjectEntry;
    const pi = (connectionState: QaapAgentTaskAgentOption['connectionState']): QaapAgentTaskAgentOption =>
        ({ id: 'pi', label: 'Pi', available: true, connectionState });

    function createUi(snapshotAgents: () => QaapAgentTaskAgentOption[], loads: Array<unknown>, remounts: { count: number }): {
        readonly ui: MobileProjectsTranscriptComposerUi;
        readonly host: { transcriptComposerBackendAgents: QaapAgentTaskAgentOption[] };
    } {
        const host = {
            transcriptComposerPinnedAgentId: 'pi',
            transcriptComposerBackendAgents: [] as QaapAgentTaskAgentOption[],
            transcriptComposerSummary: undefined,
            preparedCwdByProjectId: new Map<string, string>(),
            projectsService: { getProjectCwd: () => '/workspace/project' },
            loadBackendAgentSnapshot: async (options?: unknown) => {
                loads.push(options);
                return { agents: snapshotAgents(), qaiqModels: [], defaultAgent: 'pi' };
            },
            activeTasks: { start: () => undefined, getAgents: () => [] },
            stickyComposerAgentsUi: {
                getComposerAgentPickerAgents: (agents: QaapAgentTaskAgentOption[]) => agents,
                filterSelectableComposerAgents: (agents: QaapAgentTaskAgentOption[]) => agents.filter(a => a.available),
                reconcileStickyComposerPinnedAgent: (pinned: string | undefined) => pinned,
                ensureStickyComposerAgentSelection: async (agentId: string | undefined) => (agentId ? { agentId } : undefined),
                waitForSelectableActiveTaskAgents: async () => undefined,
            },
            transcriptStickyComposerUi: { remountTranscriptStickyComposer: () => { remounts.count++; } },
        };
        return { ui: new MobileProjectsTranscriptComposerUi(host as unknown as MobileProjectsTranscriptComposerHost), host };
    }

    beforeEach(() => {
        window.localStorage.clear();
        window.sessionStorage.clear();
    });

    it('remounts the composer when only the agent sign-in changed, so the chip drops its sign-in cue', async () => {
        let state: QaapAgentTaskAgentOption['connectionState'] = 'disconnected';
        const loads: unknown[] = [];
        const remounts = { count: 0 };
        const { ui } = createUi(() => [pi(state)], loads, remounts);

        await ui.refreshTranscriptComposerAgents(project);
        const afterFirstLoad = remounts.count;
        await ui.refreshTranscriptComposerAgents(project);
        expect(remounts.count).to.equal(afterFirstLoad, 'an unchanged catalog must not remount');

        state = 'connected';
        await ui.refreshTranscriptComposerAgents(project, { forceRefresh: true });
        expect(remounts.count).to.equal(afterFirstLoad + 1);
        expect(loads[loads.length - 1]).to.deep.equal({ forceRefresh: true });
    });

    /** Waits until `predicate` holds, failing the spec after one second. */
    async function waitUntil(predicate: () => boolean): Promise<void> {
        for (let waited = 0; waited < 1000 && !predicate(); waited += 5) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(predicate()).to.equal(true);
    }

    it('loads the catalog once for repeated composer mounts inside the throttle window', async () => {
        const loads: unknown[] = [];
        const { ui } = createUi(() => [pi('connected')], loads, { count: 0 });
        for (let mount = 0; mount < 5; mount++) {
            await ui.ensureComposerAgentCatalog(project);
        }
        expect(loads).to.have.length(1);
    });

    it('retries an empty catalog load with backoff until the catalog is populated', async () => {
        const loads: unknown[] = [];
        const { ui, host } = createUi(() => (loads.length === 1 ? [] : [pi('connected')]), loads, { count: 0 });
        (ui as unknown as { composerCatalogRetryDelaysMs: number[] }).composerCatalogRetryDelaysMs = [5, 10, 20];

        expect(await ui.ensureComposerAgentCatalog(project)).to.equal(false);
        // While the retry is scheduled, a remount neither fetches nor reports a catalog.
        expect(await ui.ensureComposerAgentCatalog(project)).to.equal(false);
        expect(loads).to.have.length(1);

        await waitUntil(() => host.transcriptComposerBackendAgents.length > 0);
        expect(loads).to.have.length(2);
        expect(await ui.ensureComposerAgentCatalog(project)).to.equal(true);
        expect(loads).to.have.length(2);
    });

    it('retries a failed catalog load with backoff, then succeeds', async () => {
        const loads: unknown[] = [];
        const { ui, host } = createUi(() => [pi('connected')], loads, { count: 0 });
        const backend = host as unknown as { loadBackendAgentSnapshot: (options?: unknown) => Promise<unknown> };
        backend.loadBackendAgentSnapshot = async (options?: unknown) => {
            loads.push(options);
            if (loads.length === 1) {
                throw new Error('backend starting');
            }
            return { agents: [pi('connected')], qaiqModels: [], defaultAgent: 'pi' };
        };
        (ui as unknown as { composerCatalogRetryDelaysMs: number[] }).composerCatalogRetryDelaysMs = [5, 10, 20];

        expect(await ui.ensureComposerAgentCatalog(project)).to.equal(false);
        expect(loads).to.have.length(1);
        await waitUntil(() => host.transcriptComposerBackendAgents.length > 0);
        expect(loads).to.have.length(2);
        expect(await ui.ensureComposerAgentCatalog(project)).to.equal(true);
        expect(loads).to.have.length(2);
    });

    it('gives up after three retries and lets the next mount start a new series', async () => {
        const loads: unknown[] = [];
        const { ui } = createUi(() => [], loads, { count: 0 });
        (ui as unknown as { composerCatalogRetryDelaysMs: number[] }).composerCatalogRetryDelaysMs = [1, 1, 1];

        await ui.ensureComposerAgentCatalog(project);
        await waitUntil(() => loads.length === 4);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(loads).to.have.length(4);

        await ui.ensureComposerAgentCatalog(project);
        expect(loads).to.have.length(5);
    });

    it('keeps a reopened Codex conversation on Codex and its model instead of falling back to OpenCode', async () => {
        const codexModel = { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6.3-astra' };
        const bigPickle = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/big-pickle' };
        const codexSummary = {
            ...buildAgentsHubIdleConversationSummary('/workspace/project'),
            id: 'conv-codex',
            agentId: 'codex',
            agentModel: codexModel,
        };
        const remounts = { count: 0 };
        const host = {
            transcriptComposerPinnedAgentId: undefined as string | undefined,
            transcriptComposerAgentModel: undefined as { provider: string; vendor: string; modelId: string } | undefined,
            transcriptComposerPrefsConvId: undefined as string | undefined,
            transcriptComposerBackendAgents: [] as QaapAgentTaskAgentOption[],
            transcriptComposerSummary: codexSummary as QaapAgentConversationSummaryDTO | undefined,
            preparedCwdByProjectId: new Map<string, string>(),
            projectsService: { getProjectCwd: () => '/workspace/project' },
            loadBackendAgentSnapshot: async () => ({
                agents: [
                    { id: 'opencode', label: 'OpenCode', available: true, connectionState: 'connected' as const },
                    { id: 'codex', label: 'Codex', available: true, connectionState: 'connected' as const },
                ],
                qaiqModels: [],
                defaultAgent: 'opencode',
            }),
            activeTasks: { start: () => undefined, getAgents: () => [] },
            stickyComposerAgentsUi: {
                getComposerAgentPickerAgents: (agents: QaapAgentTaskAgentOption[]) => agents,
                filterSelectableComposerAgents: (agents: QaapAgentTaskAgentOption[]) => agents.filter(a => a.available),
                reconcileStickyComposerPinnedAgent: (pinned: string | undefined, _a: unknown, def: string | undefined) => pinned ?? def,
                ensureStickyComposerAgentSelection: async () => ({ agentId: 'opencode', model: bigPickle }),
                ensureStickyComposerAgentModel: async () => undefined,
                waitForSelectableActiveTaskAgents: async () => undefined,
            },
            transcriptStickyComposerUi: { remountTranscriptStickyComposer: () => { remounts.count++; } },
        };
        const ui = new MobileProjectsTranscriptComposerUi(host as unknown as MobileProjectsTranscriptComposerHost);

        await ui.refreshTranscriptComposerAgents(project);

        expect(host.transcriptComposerPinnedAgentId).to.equal('codex');
        expect(host.transcriptComposerAgentModel).to.deep.equal(codexModel);
        expect(remounts.count).to.equal(1);
    });

    it('does not clobber a newly opened conversation when a pre-switch idle catalog refresh resolves later', async () => {
        const codexModel = { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6.3-astra' };
        const bigPickle = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/big-pickle' };
        const idleSummary = buildAgentsHubIdleConversationSummary('/workspace/project');
        const codexSummary = { ...idleSummary, id: 'conv-codex-2', agentId: 'codex', agentModel: codexModel };
        let releaseSelection!: (value: { agentId: string; model: typeof bigPickle }) => void;
        const host = {
            transcriptComposerPinnedAgentId: undefined as string | undefined,
            transcriptComposerAgentModel: undefined as { provider: string; vendor: string; modelId: string } | undefined,
            transcriptComposerPrefsConvId: undefined as string | undefined,
            transcriptComposerBackendAgents: [] as QaapAgentTaskAgentOption[],
            transcriptComposerSummary: idleSummary as QaapAgentConversationSummaryDTO | undefined,
            preparedCwdByProjectId: new Map<string, string>(),
            projectsService: { getProjectCwd: () => '/workspace/project' },
            loadBackendAgentSnapshot: async () => ({
                agents: [
                    { id: 'opencode', label: 'OpenCode', available: true, connectionState: 'connected' as const },
                    { id: 'codex', label: 'Codex', available: true, connectionState: 'connected' as const },
                ],
                qaiqModels: [],
                defaultAgent: 'opencode',
            }),
            activeTasks: { start: () => undefined, getAgents: () => [] },
            stickyComposerAgentsUi: {
                getComposerAgentPickerAgents: (agents: QaapAgentTaskAgentOption[]) => agents,
                filterSelectableComposerAgents: (agents: QaapAgentTaskAgentOption[]) => agents.filter(a => a.available),
                reconcileStickyComposerPinnedAgent: (pinned: string | undefined, _a: unknown, def: string | undefined) => pinned ?? def,
                ensureStickyComposerAgentSelection: () => new Promise<{ agentId: string; model: typeof bigPickle }>(resolve => {
                    releaseSelection = resolve;
                }),
                waitForSelectableActiveTaskAgents: async () => undefined,
            },
            transcriptStickyComposerUi: { remountTranscriptStickyComposer: () => undefined },
        };
        const ui = new MobileProjectsTranscriptComposerUi(host as unknown as MobileProjectsTranscriptComposerHost);

        const pendingRefresh = ui.refreshTranscriptComposerAgents(project);
        // Wait until ensureStickyComposerAgentSelection is awaiting.
        await waitUntil(() => typeof releaseSelection === 'function');
        // User opens a Codex conversation while the idle catalog selection is still in flight.
        host.transcriptComposerSummary = codexSummary;
        host.transcriptComposerPrefsConvId = codexSummary.id;
        host.transcriptComposerPinnedAgentId = 'codex';
        host.transcriptComposerAgentModel = codexModel;

        releaseSelection({ agentId: 'opencode', model: bigPickle });
        await pendingRefresh;

        expect(host.transcriptComposerPinnedAgentId).to.equal('codex');
        expect(host.transcriptComposerAgentModel).to.deep.equal(codexModel);
    });
});
