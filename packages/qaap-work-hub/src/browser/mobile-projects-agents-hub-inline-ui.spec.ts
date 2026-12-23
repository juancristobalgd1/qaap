// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { MobileProjectsTranscriptMessagesUserUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-user-ui';
import { Disposable } from '@theia/core/lib/common/disposable';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { ExecutionSurfaceTabId } from '@theia/qaap-shared-core/lib/common/qaap-execution-surface-tabs';
import { buildAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    MobileProjectsAgentsHubInlineUi,
    type MobileProjectsAgentsHubInlineHost,
} from './mobile-projects-agents-hub-inline-ui';
import { useSuiteAnimationFrameStub } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('mobile-projects-agents-hub-inline-ui', () => {

    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    useSuiteAnimationFrameStub();

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function createHost(overrides: Partial<MobileProjectsAgentsHubInlineHost> = {}): MobileProjectsAgentsHubInlineHost {
        const scroll = document.createElement('div');
        const { projectsService: projectsServiceOverride, ...restOverrides } = overrides;
        const base: MobileProjectsAgentsHubInlineHost = {
            homeMode: true,
            hubView: 'tasks',
            visible: true,
            scroll,
            root: document.createElement('div'),
            projects: [],
            tasksFirstLoadPending: false,
            agentsHubLegacyInbox: false,
            agentsHubSelectedProjectId: undefined,
            agentsHubShellActive: false,
            agentsHubInlineActive: false,
            agentsHubInlineChatHost: undefined,
            agentsHubInlineTranscriptRoot: undefined,
            agentsHubInlineExecutionRoot: undefined,
            agentsHubInlineTabStrip: undefined,
            replacingTranscriptSheet: false,
            transcriptOpenSummaryId: undefined,
            transcriptOpenSummary: undefined,
            transcriptOpenProject: undefined,
            transcriptSheet: undefined,
            transcriptTabStrip: undefined,
            sessionsSidebar: undefined,
            transcriptLastStatus: undefined,
            transcriptLastFingerprint: undefined,
            transcriptLastConv: undefined,
            transcriptConversationCache: new Map(),
            transcriptLastSseDeltaAt: undefined,
            transcriptLastStreamProgressAt: undefined,
            transcriptLastSemanticProgressKey: undefined,
            transcriptChatHost: undefined,
            transcriptReviewHost: undefined,
            transcriptPreviewHost: undefined,
            transcriptFilesHost: undefined,
            transcriptTerminalHost: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerProject: undefined,
            transcriptComposerSummary: undefined,
            transcriptComposerMountKey: undefined,
            transcriptComposerContext: [],
            transcriptComposerPinnedAgentId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerPrefsConvId: undefined,
            transcriptComposerDraft: '',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerPrefsPersistTimer: undefined,
            transcriptUserScrollPinDispose: Disposable.NULL,
            transcriptTheiaSessionByConversationId: new Map(),
            transcriptUi: {} as MobileProjectsAgentsHubInlineHost['transcriptUi'],
            tasksHubUi: {} as MobileProjectsAgentsHubInlineHost['tasksHubUi'],
            headerExecutionTabsHost: document.createElement('div'),
            headerPreviewRunHost: document.createElement('div'),
            headerFilesMoreHost: document.createElement('div'),
            headerViewModeSwitchHost: document.createElement('div'),
            preparedCwdByProjectId: new Map(),
            projectsService: {
                resolveCurrentWorkspaceProject: () => undefined,
                getProjectCwd: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
            transcriptSheetUi: {} as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
            executionSurfaceTabsUi: {} as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
            transcriptComposerUi: {} as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
            transcriptStickyComposerUi: {} as MobileProjectsAgentsHubInlineHost['transcriptStickyComposerUi'],
            transcriptHeaderUi: { refreshTranscriptExecutionChrome: () => undefined } as unknown as MobileProjectsAgentsHubInlineHost['transcriptHeaderUi'],
            transcriptSurfacesUi: {
                syncHeaderPreviewRunButton: () => undefined,
                hideHeaderPreviewRunButton: () => undefined,
                syncHeaderFilesMoreButton: () => undefined,
                hideHeaderFilesMoreButton: () => undefined,
                syncHeaderViewModeSwitch: () => undefined,
                hideHeaderViewModeSwitch: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSurfacesUi'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptMessagesUi: {} as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
            renderHeader: () => undefined,
            renderSubtitle: () => undefined,
            renderList: () => undefined,
            stickyComposerRenderUi: {} as MobileProjectsAgentsHubInlineHost['stickyComposerRenderUi'],
            detachTranscriptReviewWidget: () => undefined,
            disposeTranscriptEmbeddedPreview: () => undefined,
            notifyWorkspaceHubBottomBarRefresh: () => undefined,
            resolveHomePinnedProject: () => undefined,
            updateTasksAttentionChrome: () => undefined,
            conversationsForProject: () => [],
            conversationIndexUi: {
                conversationsForProject: () => [],
            } as unknown as MobileProjectsAgentsHubInlineHost['conversationIndexUi'],
            onNewClick: async () => undefined,
            onOpenLocalProject: async () => undefined,
            onStartNewProject: async () => undefined,
            onOpenLocalWorkspaceFolder: async () => undefined,
        };
        return {
            ...base,
            ...restOverrides,
            projectsService: {
                resolveCurrentWorkspaceProject: () => undefined,
                getProjectCwd: () => undefined,
                isDesktop: () => false,
                ...(projectsServiceOverride as object | undefined),
            } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
        };
    }

    it('shows no "Add your first project" onboarding when no project is available', () => {
        const host = createHost({ readQaapSignedIn: () => true });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.renderAgentsHubExecutionShell();
        expect(host.scroll.querySelector('.theia-mobile-agent-transcript-empty.theia-mod-no-project')).to.not.equal(null);
        expect(host.scroll.querySelector('.theia-mobile-agents-hub-onboarding')).to.equal(null);
        expect(host.scroll.textContent).not.to.include('Add your first project');
        expect(host.scroll.textContent).not.to.include('Start new project');
        expect(host.scroll.querySelector('.theia-mobile-agents-hub-signin-btn')).to.equal(null);
    });

    it('shows a centred "Start with a project" state on the web so a first visit is not blank', () => {
        let added = 0;
        const host = createHost({ readQaapSignedIn: () => true, onNewClick: async () => { added++; } });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.renderAgentsHubExecutionShell();
        const empty = host.scroll.querySelector('.theia-mod-no-project .theia-mobile-start-project-empty');
        expect(empty?.querySelector('.q-empty-title')?.textContent).to.equal('Start with a project');
        const buttons = empty?.querySelectorAll('button') ?? [];
        expect(buttons.length).to.equal(1);
        expect(buttons[0].textContent).to.equal('Add repository');
        buttons[0].click();
        expect(added).to.equal(1);
    });

    it('offers "Open local folder…" and "Clone repository…" on the desktop app', () => {
        let opened = 0;
        let added = 0;
        const host = createHost({
            readQaapSignedIn: () => true,
            onNewClick: async () => { added++; },
            onOpenLocalProject: async () => { opened++; },
            projectsService: { isDesktop: () => true } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.renderAgentsHubExecutionShell();
        const empty = host.scroll.querySelector('.theia-mod-no-project .theia-mobile-start-project-empty');
        const primary = empty?.querySelector<HTMLButtonElement>('.theia-mobile-start-project-primary');
        const secondary = empty?.querySelector<HTMLButtonElement>('.theia-mobile-start-project-secondary');
        expect(primary?.textContent).to.equal('Open local folder…');
        expect(secondary?.textContent).to.equal('Clone repository…');
        primary?.click();
        secondary?.click();
        expect(opened).to.equal(1);
        expect(added).to.equal(1);
    });

    it('keeps only a GitHub sign-in action when the user is signed out and has no project', () => {
        const host = createHost({ readQaapSignedIn: () => false });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.renderAgentsHubExecutionShell();
        const signIn = host.scroll.querySelector('.theia-mobile-agents-hub-signin-btn');
        expect(signIn).to.not.equal(null);
        expect(signIn?.textContent).to.include('Sign in with GitHub');
        expect(host.scroll.textContent).not.to.include('Start new project');
        expect(host.scroll.textContent).not.to.include('Add your first project');
    });

    const openSummary = (): QaapAgentConversationSummaryDTO => ({
        id: 'conv-open',
        cwd: '/tmp/demo',
        agentId: 'task',
        title: 'Fix login',
        status: 'streaming',
        createdAt: 1,
        updatedAt: 2,
        messageCount: 3,
    });

    it('optimistic submit conversation keeps the approval policy so composer hydration cannot reset it', () => {
        const ui = new MobileProjectsAgentsHubInlineUi(createHost());
        const conv = ui.buildOptimisticSubmitConversation({
            ...openSummary(),
            agentId: 'opencode',
            approvalPolicyId: 'request-approval',
            autoApprove: false,
            interactionModeId: 'build',
        }, 'run lint', 'opencode');
        expect(conv.approvalPolicyId).to.equal('request-approval');
        expect(conv.autoApprove).to.equal(false);
        expect(conv.interactionModeId).to.equal('build');
    });

    it('optimistic submit message carries the attached plugin ids, and none when there are none', () => {
        const ui = new MobileProjectsAgentsHubInlineUi(createHost());
        const withPlugins = ui.buildOptimisticSubmitConversation(openSummary(), 'hi', 'task', undefined, undefined, ['figma@official']);
        const without = ui.buildOptimisticSubmitConversation(openSummary(), 'hi', 'task');
        expect(withPlugins.messages.find(message => message.role === 'user')?.pluginIds).to.deep.equal(['figma@official']);
        expect(without.messages.find(message => message.role === 'user')).to.not.have.property('pluginIds');
    });

    it('first send from the empty chat paints the attached plugin chip with the optimistic bubble', () => {
        let painted: QaapAgentConversationDTO | undefined;
        const ui = new MobileProjectsAgentsHubInlineUi(createHost({
            transcriptMessagesUi: { renderTranscriptMessages: (_host: HTMLElement, conv: QaapAgentConversationDTO) => { painted = conv; } },
            transcriptLiveUi: { seedTranscriptSemanticProgressClock: () => undefined },
        } as Partial<MobileProjectsAgentsHubInlineHost>));
        ui.renderAgentsHubIdleSubmitOptimistic(
            document.createElement('div'), openSummary(), 'que puede hacer este plugin', 'opencode', undefined, undefined, ['pdf@qaaq-office']);

        const message = painted!.messages.find(item => item.role === 'user')!;
        expect(message.pluginIds).to.deep.equal(['pdf@qaaq-office']);
        // The same message through the bubble renderer the transcript uses: a plugin chip above the bubble.
        const userUi = new MobileProjectsTranscriptMessagesUserUi(
            { transcriptComposerSummary: undefined } as never,
            {} as never,
            { renderTranscriptRichContent: (el: HTMLElement, text: string) => { el.textContent = text; } } as never,
            () => undefined,
        );
        const wrap = userUi.createTranscriptUserMessageRow(message, painted!, { readOnly: true });
        expect(wrap.querySelector('.theia-mobile-agent-transcript-user-context-chips [data-kind="plugin"]')?.textContent).to.equal('Pdf');
        expect(wrap.querySelector('.theia-mobile-agent-transcript-msg.theia-mod-user [data-kind="plugin"]')).to.equal(null);
    });

    it('skips full hub list rebuild when transcript overlay is open on any hub view', () => {
        const ui = new MobileProjectsAgentsHubInlineUi(createHost({
            hubView: 'review',
            transcriptSheet: document.createElement('div'),
            transcriptOpenSummaryId: 'conv-open',
            transcriptOpenSummary: openSummary(),
        }));
        expect(ui.shouldSkipFullRenderListOnConversationTick()).to.equal(true);
    });

    it('does not skip hub list rebuild when transcript overlay is closed', () => {
        const ui = new MobileProjectsAgentsHubInlineUi(createHost({
            hubView: 'review',
            transcriptOpenSummaryId: 'conv-open',
            transcriptOpenSummary: openSummary(),
        }));
        expect(ui.shouldSkipFullRenderListOnConversationTick()).to.equal(false);
    });

    it('resolveAgentsHubShellSummary prefers an active project conversation over the idle placeholder', () => {
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        const active = openSummary();
        const ui = new MobileProjectsAgentsHubInlineUi(createHost({
            conversationsForProject: () => [active],
        }));
        expect(ui.resolveAgentsHubShellSummary(project)).to.equal(active);
    });

    it('renderAgentsHubShellChat keeps a streaming summary as working when no full document is cached', () => {
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        let rendered: QaapAgentConversationDTO | undefined;
        const host = createHost({
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => false,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptSheetUi: {
                summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                    id: summary.id,
                    cwd: summary.cwd,
                    agentId: summary.agentId,
                    title: summary.title,
                    status: 'idle',
                    createdAt: summary.createdAt,
                    updatedAt: summary.updatedAt,
                    messages: [],
                }),
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
            transcriptMessagesUi: {
                renderTranscriptMessages: (_host: HTMLElement, conv: QaapAgentConversationDTO) => { rendered = conv; },
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.renderAgentsHubShellChat(document.createElement('div'), project, openSummary());
        expect(rendered?.id).to.equal('conv-open');
        expect(rendered?.status).to.equal('streaming');
        expect(rendered?.messages).to.deep.equal([]);
    });

    it('opens for real the running task the shell shows after a reload, once, and never the empty one', async () => {
        const project = { id: 'p1', name: 'app' } as MobileProjectEntry;
        const running = { id: 'c1', cwd: '/app', title: 'T', status: 'streaming' } as QaapAgentConversationSummaryDTO;
        const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));
        const opened: string[] = [];
        class TestUi extends MobileProjectsAgentsHubInlineUi {
            shown: QaapAgentConversationSummaryDTO = running;
            override resolveAgentsHubShellSummary(): QaapAgentConversationSummaryDTO { return this.shown; }
            protected override ensureAgentsHubExecutionShell(): HTMLElement | undefined {
                host.agentsHubShellActive = true;
                host.agentsHubInlineChatHost = document.body.appendChild(document.createElement('div'));
                return host.agentsHubInlineChatHost;
            }
            override async openAgentsHubInlineTranscript(_project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void> {
                opened.push(summary.id);
                host.agentsHubInlineActive = true;
            }
        }
        const host = createHost({ transcriptOpenProject: project, projects: [project] });
        const ui = new TestUi(host);
        (ui as unknown as { resolveAgentsHubShellProject(): MobileProjectEntry }).resolveAgentsHubShellProject = () => project;
        ui.renderAgentsHubExecutionShell();
        ui.renderAgentsHubExecutionShell();
        expect(opened).to.deep.equal([]);
        await settle();
        ui.renderAgentsHubExecutionShell();
        await settle();
        expect(opened).to.deep.equal(['c1']);

        // A submit opened its own conversation meanwhile, or there is nothing running.
        host.agentsHubInlineActive = false;
        ui.renderAgentsHubExecutionShell();
        host.agentsHubInlineActive = true;
        await settle();
        host.agentsHubInlineActive = false;
        ui.shown = buildAgentsHubIdleConversationSummary('/app');
        ui.renderAgentsHubExecutionShell();
        await settle();
        expect(opened).to.deep.equal(['c1']);
    });

    it('skips full hub list rebuild when agents hub execution shell is mounted idle', () => {
        const executionRoot = document.createElement('div');
        const scroll = document.createElement('div');
        scroll.append(executionRoot);
        document.body.append(scroll);
        try {
            const ui = new MobileProjectsAgentsHubInlineUi(createHost({
                hubView: 'tasks',
                homeMode: true,
                agentsHubShellActive: true,
                agentsHubInlineExecutionRoot: executionRoot,
                scroll,
            }));
            expect(ui.shouldSkipFullRenderListOnConversationTick()).to.equal(true);
        } finally {
            scroll.remove();
        }
    });

    it('schedules sidebar refresh instead of immediate rebuild during chrome refresh', () => {
        let scheduleCalls = 0;
        let refreshCalls = 0;
        const ui = new MobileProjectsAgentsHubInlineUi(createHost({
            sessionsSidebar: {
                isVisible: () => true,
                refreshList: () => { refreshCalls++; },
                scheduleRefreshList: () => { scheduleCalls++; },
            },
        }));
        ui.refreshWorkHubConversationChrome();
        expect(scheduleCalls).to.equal(1);
        expect(refreshCalls).to.equal(0);
    });

    it('openAgentsHubInlineTranscript mounts execution shell instead of rebuilding hub list', async () => {
        let renderListCalls = 0;
        let shownTab: string | undefined;
        let messagesShown = false;
        let mountedTab: string | undefined;
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        const host = createHost({
            projects: [project],
            agentsHubSelectedProjectId: project.id,
            projectsService: {
                getProjectCwd: () => '/tmp/demo',
            } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
            renderList: () => { renderListCalls++; },
            executionSurfaceTabsUi: {
                setExecutionSurfaceTab: () => undefined,
                executionSurfaceTabForProject: () => 'terminal',
                showOnlyExecutionSurfaceTab: (tab: ExecutionSurfaceTabId) => { shownTab = tab; },
                showMessagesKeepingDock: () => { messagesShown = true; },
                mountTranscriptSurfaceTab: (
                    _project: MobileProjectEntry,
                    _summary: QaapAgentConversationSummaryDTO,
                    tab: ExecutionSurfaceTabId,
                ) => { mountedTab = tab; },
                buildTranscriptTabStrip: () => document.createElement('div'),
                refreshExecutionSurfaceTabStripState: () => undefined,
                syncExecutionSurfaceChrome: () => undefined,
                restoreActiveExecutionSurface: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
            transcriptComposerUi: {
                refreshTranscriptComposerAgents: async () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: () => undefined,
                flushTranscriptComposerPrefs: async () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptStickyComposerUi'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                ensureTranscriptConversationRefresh: () => undefined,
                scheduleTranscriptConversationRefresh: () => undefined,
                refreshOpenTranscriptConversation: async () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => false,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptMessagesUi: {
                renderTranscriptMessages: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
            stickyComposerRenderUi: {
                renderStickyComposer: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['stickyComposerRenderUi'],
            transcriptSheetUi: {
                closeTranscriptSheet: () => undefined,
                summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                    id: summary.id,
                    cwd: summary.cwd,
                    agentId: summary.agentId,
                    title: summary.title,
                    status: summary.status,
                    createdAt: summary.createdAt,
                    updatedAt: summary.updatedAt,
                    messages: [],
                }),
                createTranscriptSheetSurfaceHosts: () => ({
                    reviewHost: document.createElement('div'),
                    previewHost: document.createElement('div'),
                    filesHost: document.createElement('div'),
                    terminalHost: document.createElement('div'),
                }),
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        document.body.append(host.scroll);
        try {
            await ui.openAgentsHubInlineTranscript(project, {
                ...openSummary(),
                status: 'failed',
            });
            expect(renderListCalls).to.equal(0);
            expect(host.agentsHubInlineExecutionRoot?.parentElement).to.equal(host.scroll);
            expect(host.agentsHubInlineChatHost?.isConnected).to.equal(true);
            expect(host.agentsHubInlineExecutionRoot?.contains(host.agentsHubInlineChatHost!)).to.equal(true);
            // Opening a conversation goes through the dock-preserving Messages switch, not a plain show.
            expect(messagesShown).to.equal(true);
            expect(shownTab).to.equal(undefined);
            expect(mountedTab).to.equal('messages');
        } finally {
            host.scroll.remove();
        }
    });

    it('openAgentsHubInlineTranscript reuses the idle execution shell and only swaps conversation data', async () => {
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        let renderedConversationId: string | undefined;
        const host = createHost({
            projects: [project],
            agentsHubSelectedProjectId: project.id,
            projectsService: {
                getProjectCwd: () => '/tmp/demo',
            } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
            executionSurfaceTabsUi: {
                setExecutionSurfaceTab: () => undefined,
                executionSurfaceTabForProject: () => 'messages',
                showOnlyExecutionSurfaceTab: () => undefined,
                showMessagesKeepingDock: () => undefined,
                mountTranscriptSurfaceTab: () => undefined,
                buildTranscriptTabStrip: () => document.createElement('div'),
                refreshExecutionSurfaceTabStripState: () => undefined,
                syncExecutionSurfaceChrome: () => undefined,
                restoreActiveExecutionSurface: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
            transcriptComposerUi: {
                refreshTranscriptComposerAgents: async () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: () => undefined,
                flushTranscriptComposerPrefs: async () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptStickyComposerUi'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                ensureTranscriptConversationRefresh: () => undefined,
                scheduleTranscriptConversationRefresh: () => undefined,
                refreshOpenTranscriptConversation: async () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => false,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptMessagesUi: {
                renderTranscriptMessages: (_host: HTMLElement, conv: QaapAgentConversationDTO) => { renderedConversationId = conv.id; },
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
            stickyComposerRenderUi: {
                renderStickyComposer: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['stickyComposerRenderUi'],
            transcriptSheetUi: {
                closeTranscriptSheet: () => undefined,
                summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                    id: summary.id,
                    cwd: summary.cwd,
                    agentId: summary.agentId,
                    title: summary.title,
                    status: summary.status,
                    createdAt: summary.createdAt,
                    updatedAt: summary.updatedAt,
                    messages: [],
                }),
                createTranscriptSheetSurfaceHosts: () => ({
                    reviewHost: document.createElement('div'),
                    previewHost: document.createElement('div'),
                    filesHost: document.createElement('div'),
                    terminalHost: document.createElement('div'),
                }),
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        document.body.append(host.scroll);
        try {
            ui.renderAgentsHubExecutionShell();
            const idleRoot = host.agentsHubInlineExecutionRoot;
            const idleChatHost = host.agentsHubInlineChatHost;
            expect(renderedConversationId).to.equal('__qaap_agents_hub_idle__');
            await ui.openAgentsHubInlineTranscript(project, openSummary());
            expect(host.agentsHubInlineExecutionRoot).to.equal(idleRoot);
            expect(host.agentsHubInlineChatHost).to.equal(idleChatHost);
            expect(renderedConversationId).to.equal('conv-open');
        } finally {
            host.scroll.remove();
        }
    });

    it('openAgentsHubInlineTranscript preserves the active execution surface when switching conversations', async () => {
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        const executionRoot = document.createElement('div');
        const chatHost = document.createElement('div');
        executionRoot.append(chatHost);
        document.body.append(executionRoot);
        let shownTab: string | undefined;
        let mountedTab: string | undefined;
        try {
            const host = createHost({
                projects: [project],
                agentsHubInlineActive: true,
                agentsHubShellActive: true,
                transcriptOpenSummaryId: 'conv-old',
                transcriptOpenSummary: { ...openSummary(), id: 'conv-old' },
                transcriptOpenProject: project,
                agentsHubInlineExecutionRoot: executionRoot,
                agentsHubInlineChatHost: chatHost,
                transcriptChatHost: chatHost,
                executionSurfaceTabsUi: {
                    closeExecutionTabOverflowMenu: () => undefined,
                    executionSurfaceTabForProject: () => 'preview',
                    setExecutionSurfaceTab: () => undefined,
                    showOnlyExecutionSurfaceTab: (tab: ExecutionSurfaceTabId) => { shownTab = tab; },
                    showMessagesKeepingDock: () => { shownTab = 'messages'; },
                    mountTranscriptSurfaceTab: (
                        _project: MobileProjectEntry,
                        _summary: QaapAgentConversationSummaryDTO,
                        tab: ExecutionSurfaceTabId,
                    ) => { mountedTab = tab; },
                    buildTranscriptTabStrip: () => document.createElement('div'),
                    refreshExecutionSurfaceTabStripState: () => undefined,
                    syncExecutionSurfaceChrome: () => undefined,
                    restoreActiveExecutionSurface: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
                transcriptComposerUi: {
                    closeTranscriptComposerSheets: () => undefined,
                    refreshTranscriptComposerAgents: async () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
                transcriptStickyComposerUi: {
                    flushTranscriptComposerDraft: () => undefined,
                    flushTranscriptComposerPrefs: async () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptStickyComposerUi'],
                transcriptLiveUi: {
                    clearTranscriptSemanticProgressClock: () => undefined,
                    ensureTranscriptConversationRefresh: () => undefined,
                    stopTranscriptLiveWatch: () => undefined,
                    scheduleTranscriptConversationRefresh: () => undefined,
                    refreshOpenTranscriptConversation: async () => undefined,
                    peekCachedOpenTranscript: () => undefined,
                    applyCachedTranscriptOnOpen: () => false,
                    isTrustedOpenTranscriptCache: () => false,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
                transcriptMessagesUi: {
                    renderTranscriptMessages: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
                transcriptSheetUi: {
                    closeTranscriptSheet: () => undefined,
                    summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                        id: summary.id,
                        cwd: summary.cwd,
                        agentId: summary.agentId,
                        title: summary.title,
                        status: summary.status,
                        createdAt: summary.createdAt,
                        updatedAt: summary.updatedAt,
                        messages: [],
                    }),
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
                stickyComposerRenderUi: {
                    renderStickyComposer: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['stickyComposerRenderUi'],
                transcriptUi: {
                    disposeList: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptUi'],
            });
            const ui = new MobileProjectsAgentsHubInlineUi(host);
            ui.syncAgentsHubInlineExecutionHeader = () => undefined;
            await ui.openAgentsHubInlineTranscript(project, { ...openSummary(), id: 'conv-new' });
            expect(shownTab).to.equal('messages');
            expect(mountedTab).to.equal('messages');
        } finally {
            executionRoot.remove();
        }
    });

    it('switching conversations paints only the target, never the idle shell or another run in between', async () => {
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        const executionRoot = document.createElement('div');
        const chatHost = document.createElement('div');
        executionRoot.append(chatHost);
        document.body.append(executionRoot);
        const renderedIds: string[] = [];
        try {
            const host = createHost({
                projects: [project],
                agentsHubInlineActive: true,
                agentsHubShellActive: true,
                transcriptOpenSummaryId: 'conv-old',
                transcriptOpenSummary: { ...openSummary(), id: 'conv-old' },
                transcriptOpenProject: project,
                agentsHubInlineExecutionRoot: executionRoot,
                agentsHubInlineChatHost: chatHost,
                transcriptChatHost: chatHost,
                agentsHubSelectedProjectId: 'proj-1',
                // Another run streaming in the same project: the idle shell would adopt and paint it.
                conversationsForProject: () => [{ ...openSummary(), id: 'conv-other-run', status: 'streaming' }],
                executionSurfaceTabsUi: {
                    closeExecutionTabOverflowMenu: () => undefined,
                    executionSurfaceTabForProject: () => 'messages',
                    setExecutionSurfaceTab: () => undefined,
                    showOnlyExecutionSurfaceTab: () => undefined,
                    showMessagesKeepingDock: () => undefined,
                    mountTranscriptSurfaceTab: () => undefined,
                    buildTranscriptTabStrip: () => document.createElement('div'),
                    refreshExecutionSurfaceTabStripState: () => undefined,
                    syncExecutionSurfaceChrome: () => undefined,
                    restoreActiveExecutionSurface: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
                transcriptComposerUi: {
                    closeTranscriptComposerSheets: () => undefined,
                    refreshTranscriptComposerAgents: async () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
                transcriptStickyComposerUi: {
                    flushTranscriptComposerDraft: () => undefined,
                    flushTranscriptComposerPrefs: async () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptStickyComposerUi'],
                transcriptLiveUi: {
                    clearTranscriptSemanticProgressClock: () => undefined,
                    ensureTranscriptConversationRefresh: () => undefined,
                    stopTranscriptLiveWatch: () => undefined,
                    scheduleTranscriptConversationRefresh: () => undefined,
                    refreshOpenTranscriptConversation: async () => undefined,
                    peekCachedOpenTranscript: () => undefined,
                    applyCachedTranscriptOnOpen: () => false,
                    isTrustedOpenTranscriptCache: () => false,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
                transcriptMessagesUi: {
                    renderTranscriptMessages: (_host: HTMLElement, conv: QaapAgentConversationDTO) => { renderedIds.push(conv.id); },
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
                transcriptSheetUi: {
                    closeTranscriptSheet: () => undefined,
                    summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                        id: summary.id,
                        cwd: summary.cwd,
                        agentId: summary.agentId,
                        title: summary.title,
                        status: summary.status,
                        createdAt: summary.createdAt,
                        updatedAt: summary.updatedAt,
                        messages: [],
                    }),
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
                stickyComposerRenderUi: {
                    renderStickyComposer: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['stickyComposerRenderUi'],
                transcriptUi: {
                    disposeList: () => undefined,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptUi'],
            });
            const ui = new MobileProjectsAgentsHubInlineUi(host);
            ui.syncAgentsHubInlineExecutionHeader = () => undefined;
            await ui.openAgentsHubInlineTranscript(project, { ...openSummary(), id: 'conv-new' });
            expect(renderedIds).to.deep.equal(['conv-new']);
            expect(host.replacingTranscriptSheet).to.equal(false);
        } finally {
            executionRoot.remove();
        }
    });

    it('reopens an inline transcript from the conversation cache instead of preview text', async () => {
        let rendered: QaapAgentConversationSummaryDTO | import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapAgentConversationDTO | undefined;
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        const cached = {
            id: 'conv-open',
            cwd: '/tmp/demo',
            agentId: 'task',
            title: 'Fix login',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 3,
            messages: [{
                id: 'agent-1',
                role: 'agent' as const,
                content: '',
                createdAt: 2,
                segments: [{
                    type: 'thinking' as const,
                    content: 'Exploring the project',
                    startedAt: 2,
                    finishedAt: undefined,
                }],
            }],
        };
        const host = createHost({
            projects: [project],
            agentsHubInlineExecutionRoot: document.createElement('div'),
            agentsHubInlineChatHost: document.createElement('div'),
            transcriptConversationCache: new Map([[cached.id, cached]]),
            transcriptMessagesUi: {
                renderTranscriptMessages: (_host: HTMLElement, conv: typeof cached) => { rendered = conv; },
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
            executionSurfaceTabsUi: {
                setExecutionSurfaceTab: () => undefined,
                executionSurfaceTabForProject: () => 'messages',
                showOnlyExecutionSurfaceTab: () => undefined,
                showMessagesKeepingDock: () => undefined,
                mountTranscriptSurfaceTab: () => undefined,
                buildTranscriptTabStrip: () => document.createElement('div'),
                refreshExecutionSurfaceTabStripState: () => undefined,
                syncExecutionSurfaceChrome: () => undefined,
                restoreActiveExecutionSurface: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
            transcriptComposerUi: {
                refreshTranscriptComposerAgents: async () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: () => undefined,
                flushTranscriptComposerPrefs: async () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptStickyComposerUi'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                ensureTranscriptConversationRefresh: () => undefined,
                scheduleTranscriptConversationRefresh: () => undefined,
                refreshOpenTranscriptConversation: async () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => true,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptSheetUi: {
                closeTranscriptSheet: () => undefined,
                summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                    id: summary.id,
                    cwd: summary.cwd,
                    agentId: summary.agentId,
                    title: summary.title,
                    status: summary.status,
                    createdAt: summary.createdAt,
                    updatedAt: summary.updatedAt,
                    messages: [{
                        id: 'preview',
                        role: 'agent',
                        content: summary.lastMessagePreview ?? '',
                        createdAt: summary.updatedAt,
                    }],
                }),
                createTranscriptSheetSurfaceHosts: () => ({
                    reviewHost: document.createElement('div'),
                    previewHost: document.createElement('div'),
                    filesHost: document.createElement('div'),
                    terminalHost: document.createElement('div'),
                }),
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
            // Cache reopen path — trust the full document from transcriptConversationCache.
            stickyComposerRenderUi: {
                renderStickyComposer: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['stickyComposerRenderUi'],
        });
        host.agentsHubInlineExecutionRoot!.append(host.agentsHubInlineChatHost!);
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.syncAgentsHubInlineExecutionHeader = () => undefined;
        await ui.openAgentsHubInlineTranscript(project, {
            ...openSummary(),
            lastMessageRole: 'agent',
            lastMessagePreview: 'Let me explore. [thinking] raw preview must not render',
        });

        expect(rendered).to.equal(cached);
    });

    it('openAgentsHubInlineTranscript no-ops when the same inline transcript is already open', async () => {
        let stopLiveWatchCalls = 0;
        let renderMessagesCalls = 0;
        let renderShellCalls = 0;
        const project = {
            id: 'proj-1',
            name: 'demo',
            status: 'working',
            isCurrent: true,
        } as MobileProjectEntry;
        const summary = openSummary();
        const executionRoot = document.createElement('div');
        const chatHost = document.createElement('div');
        chatHost.textContent = 'stable transcript';
        executionRoot.append(chatHost);
        document.body.append(executionRoot);
        try {
            const host = createHost({
                projects: [project],
                agentsHubInlineActive: true,
                agentsHubShellActive: true,
                transcriptOpenSummaryId: summary.id,
                transcriptOpenSummary: summary,
                transcriptOpenProject: project,
                agentsHubInlineExecutionRoot: executionRoot,
                agentsHubInlineChatHost: chatHost,
                transcriptLiveUi: {
                    clearTranscriptSemanticProgressClock: () => undefined,
                    stopTranscriptLiveWatch: () => { stopLiveWatchCalls++; },
                    peekCachedOpenTranscript: () => undefined,
                    applyCachedTranscriptOnOpen: () => false,
                    isTrustedOpenTranscriptCache: () => false,
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
                transcriptMessagesUi: {
                    renderTranscriptMessages: () => { renderMessagesCalls++; },
                } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
            });
            const ui = new MobileProjectsAgentsHubInlineUi(host);
            const originalRenderShell = ui.renderAgentsHubExecutionShell.bind(ui);
            ui.renderAgentsHubExecutionShell = () => {
                renderShellCalls++;
                originalRenderShell();
            };
            await ui.openAgentsHubInlineTranscript(project, summary);
            expect(stopLiveWatchCalls).to.equal(0);
            expect(renderMessagesCalls).to.equal(0);
            expect(renderShellCalls).to.equal(0);
            expect(chatHost.textContent).to.equal('stable transcript');
        } finally {
            executionRoot.remove();
        }
    });

    it('closeAgentsHubSession skips hub list rebuild while switching inline transcripts', () => {
        let renderListCalls = 0;
        const host = createHost({
            replacingTranscriptSheet: true,
            agentsHubInlineActive: true,
            agentsHubShellActive: true,
            transcriptOpenSummaryId: 'conv-a',
            agentsHubInlineChatHost: document.createElement('div'),
            renderList: () => { renderListCalls++; },
            executionSurfaceTabsUi: {
                closeExecutionTabOverflowMenu: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['executionSurfaceTabsUi'],
            transcriptComposerUi: {
                closeTranscriptComposerSheets: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptComposerUi'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => false,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptUi: {
                disposeList: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptUi'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.closeAgentsHubSession();
        expect(renderListCalls).to.equal(0);
    });

    it('resetAgentsHubIdleTranscriptShell clears idle cache and re-renders empty chat', () => {
        const project = { id: 'proj-1', name: 'qaap' } as MobileProjectEntry;
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        let rendered = false;
        const host = createHost({
            agentsHubShellActive: true,
            agentsHubInlineChatHost: chatHost,
            transcriptLastConv: {
                id: '__qaap_agents_hub_idle__',
                cwd: '/workspace',
                agentId: 'codex',
                status: 'streaming',
                createdAt: Date.now(),
                updatedAt: Date.now(),
                messages: [{ id: 'u1', role: 'user', content: 'hello', createdAt: Date.now() }],
            } as MobileProjectsAgentsHubInlineHost['transcriptLastConv'],
            transcriptConversationCache: new Map([
                ['__qaap_agents_hub_idle__', {
                    id: '__qaap_agents_hub_idle__',
                    cwd: '/workspace',
                    agentId: 'codex',
                    status: 'streaming',
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                    messages: [{ id: 'u1', role: 'user', content: 'hello', createdAt: Date.now() }],
                } as NonNullable<MobileProjectsAgentsHubInlineHost['transcriptLastConv']>],
            ]),
            projectsService: {
                getProjectCwd: () => '/workspace',
            } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
            transcriptSheetUi: {
                summaryToTranscriptPlaceholder: (summary: QaapAgentConversationSummaryDTO) => ({
                    id: summary.id,
                    cwd: summary.cwd,
                    agentId: summary.agentId,
                    title: summary.title,
                    status: summary.status,
                    createdAt: summary.createdAt,
                    updatedAt: summary.updatedAt,
                    messages: [],
                }),
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptSheetUi'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => false,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptUi: {
                disposeList: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptUi'],
            transcriptMessagesUi: {
                renderTranscriptMessages: () => { rendered = true; },
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptMessagesUi'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.resetAgentsHubIdleTranscriptShell(project);
        expect(host.transcriptLastConv).to.equal(undefined);
        expect(host.transcriptConversationCache.has('__qaap_agents_hub_idle__')).to.equal(false);
        expect(rendered).to.equal(true);
    });

    it('resetAgentsHubIdleTranscriptShell drops the previous task as the composer target', () => {
        const project = { id: 'proj-1', name: 'notes-dev' } as MobileProjectEntry;
        const previousTask = {
            id: 'task-previous',
            cwd: '/workspace',
            agentId: 'codex',
            title: 'Write a 300-line JavaScript file',
            status: 'settled',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 2,
        } as QaapAgentConversationSummaryDTO;
        const host = createHost({
            agentsHubShellActive: false,
            transcriptOpenSummaryId: 'task-previous',
            transcriptOpenSummary: previousTask,
            transcriptComposerSummary: previousTask,
            transcriptComposerMountKey: 'proj-1|task-previous',
            projectsService: {
                getProjectCwd: () => '/workspace',
            } as unknown as MobileProjectsAgentsHubInlineHost['projectsService'],
            transcriptLiveUi: {
                clearTranscriptSemanticProgressClock: () => undefined,
                stopTranscriptLiveWatch: () => undefined,
                peekCachedOpenTranscript: () => undefined,
                applyCachedTranscriptOnOpen: () => false,
                isTrustedOpenTranscriptCache: () => false,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptLiveUi'],
            transcriptUi: {
                disposeList: () => undefined,
            } as unknown as MobileProjectsAgentsHubInlineHost['transcriptUi'],
        });
        const ui = new MobileProjectsAgentsHubInlineUi(host);
        ui.resetAgentsHubIdleTranscriptShell(project);
        expect(host.transcriptOpenSummaryId).to.equal(undefined);
        expect(host.transcriptComposerSummary).to.equal(undefined);
        expect(host.transcriptComposerMountKey).to.equal(undefined);
        expect(host.transcriptOpenProject?.id).to.equal(project.id);
        expect(host.transcriptComposerProject?.id).to.equal(project.id);
    });
});
