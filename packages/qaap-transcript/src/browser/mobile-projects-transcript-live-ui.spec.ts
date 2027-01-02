// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Event as TheiaEvent } from '@theia/core/lib/common/event';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import { resetOptimisticallyResolvedApprovalsForTests } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    enableTranscriptRenderMetrics,
    getTranscriptRenderMetricsSnapshot,
    resetTranscriptRenderMetrics,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import { TRANSCRIPT_TOOL_USE_ID_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import { TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';
import { TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS } from './qaap-transcript-inline-approval-ui';
import { MobileProjectsTranscriptLiveUi, type MobileProjectsTranscriptLiveHost } from './mobile-projects-transcript-live-ui';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { clearQaapPreviewDismissedByUser, markQaapPreviewDismissedByUser } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';

disableImportJSDOM();

describe('MobileProjectsTranscriptLiveUi', () => {

    useSuiteJSDOM();

    beforeEach(() => {
        if (!HTMLElement.prototype.scrollIntoView) {
            HTMLElement.prototype.scrollIntoView = () => undefined;
        }
        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
    });

    afterEach(() => {
        resetOptimisticallyResolvedApprovalsForTests();
        resetTranscriptRenderMetrics();
        enableTranscriptRenderMetrics(false);
    });

    function approval(): QaapAgentApprovalRequestDTO {
        return {
            id: 'approval-1',
            conversationId: 'conv-approval',
            cwd: '/repo',
            agentId: 'codex',
            conversationTitle: 'Approval',
            kind: 'tool',
            toolName: 'Shell',
            toolUseId: 'tool-1',
            summary: 'Run test command',
            createdAt: 10,
        };
    }

    function conversation(): QaapAgentConversationDTO {
        return {
            id: 'conv-approval',
            cwd: '/repo',
            agentId: 'codex',
            title: 'Approval',
            status: 'streaming',
            autoApprove: false,
            createdAt: 1,
            updatedAt: 10,
            messages: [{
                id: 'agent-1',
                role: 'agent',
                content: '',
                createdAt: 5,
                segments: [{
                    type: 'tool',
                    name: 'Shell',
                    toolUseId: 'tool-1',
                    args: '{"cmd":"npm test"}',
                    finished: false,
                }],
            }],
        };
    }

    function createHost(chatHost: HTMLElement, composerHost: HTMLElement): MobileProjectsTranscriptLiveHost {
        return {
            transcriptOpenSummaryId: 'conv-approval',
            transcriptOpenSummary: undefined,
            transcriptOpenProject: undefined,
            transcriptLastConv: undefined,
            transcriptConversationCache: new Map(),
            transcriptLastFingerprint: undefined,
            transcriptLastStreamProgressAt: undefined,
            transcriptLastSemanticProgressKey: undefined,
            transcriptLastTransportEventAt: undefined,
            transcriptLastSseDeltaAt: undefined,
            transcriptLastStatus: undefined,
            transcriptScheduleRefresh: undefined,
            transcriptSheet: chatHost,
            agentsHubInlineActive: false,
            transcriptChatHost: chatHost,
            agentsHubInlineChatHost: undefined,
            transcriptComposerSummary: undefined,
            transcriptComposerHost: composerHost,
            transcriptComposerPrefsConvId: undefined,
            transcriptComposerSendRefresh: undefined,
            transcriptPreviewRequestPending: false,
            transcriptPreviewRequestRunning: false,
            transcriptPreviewSuppressedByUser: false,
            transcriptApprovalRefreshTimer: undefined,
            cachedAgentApprovals: [approval()],
            projectsService: {} as MobileProjectsTranscriptLiveHost['projectsService'],
            conversations: undefined,
            transcriptMessagesUi: {
                createTranscriptToolApprovalActions: () => {
                    const card = document.createElement('div');
                    card.className = `${TRANSCRIPT_APPROVAL_CARD_CLASS} theia-mod-inline`;
                    return card;
                },
            } as unknown as MobileProjectsTranscriptLiveHost['transcriptMessagesUi'],
            transcriptUi: {} as MobileProjectsTranscriptLiveHost['transcriptUi'],
            transcriptStickyComposerUi: {} as MobileProjectsTranscriptLiveHost['transcriptStickyComposerUi'],
            transcriptHeaderUi: {} as MobileProjectsTranscriptLiveHost['transcriptHeaderUi'],
            executionSurfaceTabsUi: {} as MobileProjectsTranscriptLiveHost['executionSurfaceTabsUi'],
            conversationsForProject: () => [],
            findConversationSummaryById: () => undefined,
            conversationsOnDidChange: TheiaEvent.None,
            syncTranscriptPreviewFromConversation: async () => undefined,
            beginTranscriptDevPreviewRequest: () => undefined,
            stageTranscriptPreviewReadyUrl: () => undefined,
            handleTranscriptStatusForAutoVerify: () => undefined,
            isPendingNewChatSummary: () => false,
            ensureTranscriptConversationRefresh: () => undefined,
            conversationIndexUi: {} as MobileProjectsTranscriptLiveHost['conversationIndexUi'],
            getChatServiceConversation: async () => undefined,
        };
    }

    it('skips approval DOM reconciliation when the pending approval did not change', () => {
        const chatHost = document.createElement('div');
        const tool = document.createElement('details');
        tool.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, 'tool-1');
        const body = document.createElement('div');
        body.className = 'theia-mobile-agent-tool-pill-body';
        const existingCard = document.createElement('div');
        existingCard.className = `${TRANSCRIPT_APPROVAL_CARD_CLASS} theia-mod-inline`;
        body.append(existingCard);
        tool.append(body);
        chatHost.append(tool);
        document.body.append(chatHost);

        const composerHost = document.createElement('div');
        const column = document.createElement('div');
        column.className = 'theia-mobile-projects-sticky-composer-column';
        composerHost.append(column);
        document.body.append(composerHost);

        const liveUi = new MobileProjectsTranscriptLiveUi(createHost(chatHost, composerHost));
        liveUi.syncTranscriptPendingApproval(conversation());
        const mountedBar = composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`);
        expect(mountedBar).to.not.equal(null);

        liveUi.syncTranscriptPendingApproval(conversation());
        const metrics = getTranscriptRenderMetricsSnapshot();
        expect(metrics.approval_sync).to.equal(1);
        expect(metrics.approval_sync_skipped).to.equal(1);
        expect(tool.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_CLASS}`)).to.equal(existingCard);
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.equal(mountedBar);
    });

    function createComposerColumn(): HTMLElement {
        const column = document.createElement('div');
        column.className = 'theia-mobile-projects-sticky-composer-column';
        return column;
    }

    it('mounts a pending approval once the composer column appears later', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);

        const liveUi = new MobileProjectsTranscriptLiveUi(createHost(chatHost, composerHost));
        liveUi.syncTranscriptPendingApproval(conversation());
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.equal(null);

        composerHost.append(createComposerColumn());
        liveUi.syncTranscriptPendingApproval(conversation());
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.not.equal(null);
    });

    it('re-mounts a mounted pending approval when the composer is rebuilt around it', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        composerHost.append(createComposerColumn());
        document.body.append(chatHost, composerHost);

        const liveUi = new MobileProjectsTranscriptLiveUi(createHost(chatHost, composerHost));
        liveUi.syncTranscriptPendingApproval(conversation());
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.not.equal(null);

        const rebuiltColumn = createComposerColumn();
        composerHost.replaceChildren(rebuiltColumn);
        liveUi.syncTranscriptPendingApproval(conversation());
        expect(rebuiltColumn.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.not.equal(null);
    });

    it('keeps the same DOM element for a mounted pending approval on later syncs', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        composerHost.append(createComposerColumn());
        document.body.append(chatHost, composerHost);

        const liveUi = new MobileProjectsTranscriptLiveUi(createHost(chatHost, composerHost));
        liveUi.syncTranscriptPendingApproval(conversation());
        const mounted = composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`);
        expect(mounted).to.not.equal(null);

        liveUi.syncTranscriptPendingApproval(conversation());
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.equal(mounted);
    });

    it('does not bring back a pending approval after the user decided on it', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        composerHost.append(createComposerColumn());
        document.body.append(chatHost, composerHost);

        const liveUi = new MobileProjectsTranscriptLiveUi(createHost(chatHost, composerHost));
        liveUi.syncTranscriptPendingApproval(conversation());
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.not.equal(null);

        liveUi.optimisticallyDismissTranscriptApproval(approval());
        liveUi.syncTranscriptPendingApproval(conversation());
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.equal(null);
    });

    it('visual verification poll force-refreshes once pending clears', async () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        host.transcriptOpenSummaryId = 'conv-visual';
        host.transcriptOpenSummary = {
            id: 'conv-visual',
            cwd: '/repo',
            agentId: 'codex',
            title: 'Visual',
            status: 'idle',
            createdAt: 1,
            updatedAt: 10,
            messageCount: 1,
            visualVerificationPending: true,
        };
        host.transcriptLastConv = {
            id: 'conv-visual',
            cwd: '/repo',
            agentId: 'codex',
            title: 'Visual',
            status: 'idle',
            createdAt: 1,
            updatedAt: 10,
            messages: [{
                id: 'agent-1',
                role: 'agent',
                content: 'Done.\n\n[QAAP capture]',
                createdAt: 5,
            }],
        };

        let forcePollCalls = 0;
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        const liveUiAny = liveUi as unknown as {
            refreshOpenTranscriptConversation: (options?: { forcePoll?: boolean }) => Promise<void>;
            isWatchingOpenTranscript: (id: string) => boolean;
            scheduleTranscriptVisualVerificationPoll: (id: string) => void;
            stopTranscriptVisualVerificationPoll: () => void;
        };
        liveUiAny.refreshOpenTranscriptConversation = async options => {
            if (options?.forcePoll) {
                forcePollCalls += 1;
            }
        };
        liveUiAny.isWatchingOpenTranscript = () => true;

        const queued: Array<() => void> = [];
        const realSetTimeout = window.setTimeout.bind(window);
        const realClearTimeout = window.clearTimeout.bind(window);
        window.setTimeout = ((handler: TimerHandler) => {
            if (typeof handler === 'function') {
                queued.push(handler as () => void);
            }
            return 99 as unknown as number;
        }) as typeof setTimeout;
        window.clearTimeout = (() => undefined) as typeof clearTimeout;

        try {
            liveUiAny.scheduleTranscriptVisualVerificationPoll('conv-visual');
            expect(queued).to.have.length(1);

            host.transcriptOpenSummary = {
                ...host.transcriptOpenSummary!,
                visualVerificationPending: undefined,
                updatedAt: 11,
            };
            queued[0]!();
            await Promise.resolve();
            expect(forcePollCalls).to.equal(1);
        } finally {
            window.setTimeout = realSetTimeout as typeof setTimeout;
            window.clearTimeout = realClearTimeout as typeof clearTimeout;
            liveUiAny.stopTranscriptVisualVerificationPoll();
            chatHost.remove();
            composerHost.remove();
        }
    });

    it('summary subscriber re-arms the refresh when visualVerificationPending flips, without pinning a stale flag', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        host.transcriptOpenSummaryId = 'conv-visual';
        host.transcriptOpenSummary = {
            id: 'conv-visual',
            cwd: '/repo',
            agentId: 'codex',
            title: 'Visual',
            status: 'idle',
            createdAt: 1,
            updatedAt: 10,
            messageCount: 1,
        };
        const threadStore = new QaapThreadStore();
        host.conversations = { threadStore } as unknown as MobileProjectsTranscriptLiveHost['conversations'];

        let ensureCalls = 0;
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        const liveUiAny = liveUi as unknown as {
            bindOpenTranscriptThreadStore: (id: string) => void;
            ensureTranscriptConversationRefresh: () => void;
        };
        liveUiAny.ensureTranscriptConversationRefresh = () => { ensureCalls += 1; };
        liveUiAny.bindOpenTranscriptThreadStore('conv-visual');

        // Capture requested → pending true: refresh armed exactly once.
        threadStore.upsertSummary({ ...host.transcriptOpenSummary!, updatedAt: 11, visualVerificationPending: true });
        expect(host.transcriptOpenSummary!.visualVerificationPending).to.equal(true);
        expect(ensureCalls).to.equal(1);

        // Evidence landed → the fresh summary OMITS the flag; the merge must clear it (not pin true)
        // and re-arm the refresh so the "Processing…" skeleton swaps to the screenshot in place.
        threadStore.upsertSummary({ ...host.transcriptOpenSummary!, updatedAt: 12, visualVerificationPending: undefined });
        expect(host.transcriptOpenSummary!.visualVerificationPending).to.equal(undefined);
        expect(ensureCalls).to.equal(2);

        chatHost.remove();
        composerHost.remove();
    });

    it('ensureTranscriptConversationRefresh re-watches the real task when the controller still watches the pending placeholder', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        const createdSummary = {
            id: 'conv-new',
            cwd: '/repo',
            agentId: 'opencode',
            title: 'New task',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 10,
            messageCount: 1,
        };
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        const liveUiAny = liveUi as unknown as {
            refreshOpenTranscriptConversation: (options?: { forcePoll?: boolean }) => Promise<void>;
            isWatchingOpenTranscript: (id: string) => boolean;
            resolveTranscriptRefreshContext: () => unknown;
            scheduleTranscriptConversationRefresh: (project: unknown, summary: { id: string }, chatHost: HTMLElement) => void;
            ensureTranscriptLiveController: () => { watch: (id: string) => void; stopWatch: () => void; onScheduleRefresh: (() => void) | undefined };
            ensureTranscriptConversationRefresh: () => void;
        };
        liveUiAny.refreshOpenTranscriptConversation = async () => undefined;
        liveUiAny.isWatchingOpenTranscript = id => id === host.transcriptOpenSummaryId;
        const watched: string[] = [];
        liveUiAny.scheduleTranscriptConversationRefresh = (_project, summary) => { watched.push(summary.id); };
        liveUiAny.resolveTranscriptRefreshContext = () => ({ project: {}, summary: createdSummary, chatHost });

        // Task opened as the "new chat" placeholder, then the submit swaps in the created id.
        host.transcriptOpenSummaryId = 'pending-new-chat-1';
        const controller = liveUiAny.ensureTranscriptLiveController();
        controller.watch('pending-new-chat-1');
        host.transcriptScheduleRefresh = controller.onScheduleRefresh;
        host.transcriptOpenSummaryId = 'conv-new';
        host.transcriptLastConv = { ...createdSummary, messages: [{ id: 'u1', role: 'user', content: 'hi', createdAt: 5 }] };

        try {
            liveUiAny.ensureTranscriptConversationRefresh();
            expect(watched).to.deep.equal(['conv-new']);
        } finally {
            controller.stopWatch();
            chatHost.remove();
            composerHost.remove();
        }
    });

    it('does not reread a settled conversation with interactive approvals while other conversations change', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        const summary = { id: 'conv-idle', cwd: '/repo', agentId: 'claude', title: 't', status: 'idle' as const, createdAt: 1, updatedAt: 10, messageCount: 1 };
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        const liveUiAny = liveUi as unknown as {
            refreshOpenTranscriptConversation: () => Promise<void>;
            isWatchingOpenTranscript: (id: string) => boolean;
            resolveTranscriptRefreshContext: () => unknown;
            ensureTranscriptLiveController: () => { watch: (id: string) => void; stopWatch: () => void; onScheduleRefresh: (() => void) | undefined };
            ensureTranscriptConversationRefresh: () => void;
        };
        let reads = 0;
        liveUiAny.refreshOpenTranscriptConversation = async () => { reads++; };
        liveUiAny.isWatchingOpenTranscript = () => true;
        liveUiAny.resolveTranscriptRefreshContext = () => ({ project: {}, summary, chatHost });
        host.transcriptOpenSummaryId = summary.id;
        const controller = liveUiAny.ensureTranscriptLiveController();
        controller.watch(summary.id);
        host.transcriptScheduleRefresh = controller.onScheduleRefresh;
        // No approval policy stored: the default one, which asks interactively.
        host.transcriptLastConv = { ...summary, messages: [{ id: 'u1', role: 'user', content: 'hi', createdAt: 5 }] };
        reads = 0;
        try {
            for (let tick = 0; tick < 50; tick++) {
                liveUiAny.ensureTranscriptConversationRefresh();
            }
            expect(reads).to.equal(1);
        } finally {
            controller.stopWatch();
            chatHost.remove();
            composerHost.remove();
        }
    });

    it('handleTranscriptTransportReconnected rehydrates from the server and re-arms the active poll', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        const liveUiAny = liveUi as unknown as {
            refreshOpenTranscriptConversation: (options?: { forcePoll?: boolean }) => Promise<void>;
            ensureTranscriptConversationRefresh: () => void;
            ensureTranscriptLiveController: () => { ensureActivePoll: () => void };
            handleTranscriptTransportReconnected: () => void;
        };
        const refreshes: Array<{ forcePoll?: boolean } | undefined> = [];
        let ensured = 0;
        let armed = 0;
        liveUiAny.refreshOpenTranscriptConversation = async options => { refreshes.push(options); };
        liveUiAny.ensureTranscriptConversationRefresh = () => { ensured++; };
        liveUiAny.ensureTranscriptLiveController = () => ({ ensureActivePoll: () => { armed++; } });
        host.transcriptOpenSummaryId = 'conv-1';
        try {
            liveUiAny.handleTranscriptTransportReconnected();
            expect(refreshes).to.deep.equal([{ forcePoll: true }]);
            expect(ensured).to.equal(1);
            expect(armed).to.equal(1);
        } finally {
            chatHost.remove();
            composerHost.remove();
        }
    });

    it('onTranscriptUserMessageSubmitted sets preview pending without switching execution tab', () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        let activeTab: 'messages' | 'preview' = 'messages';
        const setExecutionSurfaceTabCalls: Array<'messages' | 'preview'> = [];
        const showOnlyExecutionSurfaceTabCalls: Array<'messages' | 'preview'> = [];
        let beginPreviewCalls = 0;
        const host = createHost(chatHost, composerHost);
        host.transcriptOpenSummaryId = 'conv-preview';
        host.transcriptOpenProject = {
            id: 'p1',
            name: 'Demo',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        host.transcriptOpenSummary = {
            id: 'conv-preview',
            cwd: '/tmp/demo',
            agentId: 'codex',
            title: 'Preview',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        host.executionSurfaceTabsUi = {
            executionSurfaceTabForProject: () => activeTab,
            activeExecutionTab: () => activeTab,
            setExecutionSurfaceTab: (_project: unknown, tab: 'messages' | 'preview') => {
                setExecutionSurfaceTabCalls.push(tab);
                activeTab = tab;
            },
            showOnlyExecutionSurfaceTab: (tab: 'messages' | 'preview') => {
                showOnlyExecutionSurfaceTabCalls.push(tab);
                activeTab = tab;
            },
        } as unknown as MobileProjectsTranscriptLiveHost['executionSurfaceTabsUi'];
        host.beginTranscriptDevPreviewRequest = () => {
            beginPreviewCalls += 1;
            // Like the real begin: both flags go up.
            host.transcriptPreviewRequestPending = true;
            host.transcriptPreviewRequestRunning = true;
        };
        const conv = {
            id: 'conv-preview',
            cwd: '/tmp/demo',
            agentId: 'codex',
            title: 'Preview',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messages: [],
        };
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        const liveUiAny = liveUi as unknown as {
            ensureTranscriptDevPreviewWatch: () => void;
        };
        liveUiAny.ensureTranscriptDevPreviewWatch = () => undefined;

        liveUi.onTranscriptUserMessageSubmitted(
            'Figure out how to build and run this project locally. Start the dev server, confirm it boots cleanly, and report the URL plus any setup steps I should know.',
            conv,
        );

        expect(host.transcriptPreviewRequestPending).to.equal(true);
        // Only waits on the agent: not owned by a Qaap launch, so the settle can relaunch/clear it.
        expect(host.transcriptPreviewRequestRunning).to.equal(false);
        expect(beginPreviewCalls).to.equal(1);
        expect(setExecutionSurfaceTabCalls).to.not.include('preview');
        expect(showOnlyExecutionSurfaceTabCalls).to.not.include('preview');
        expect(activeTab).to.equal('messages');

        chatHost.remove();
        composerHost.remove();
    });

    it('openReadyTranscriptPreviewUrl stages the pill but never switches to Preview, even when the user asked to run the app', async () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        const project = { id: 'vitesse-lite', name: 'vitesse-lite', status: 'working' } as import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectEntry;
        const summary = {
            id: 'conv-preview',
            cwd: '/tmp/vitesse-lite',
            agentId: 'qaiq',
            title: 'Preview',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        host.transcriptOpenProject = project;
        host.transcriptOpenSummary = summary;
        host.transcriptOpenSummaryId = summary.id;
        const selected: string[] = [];
        let stagedUrl: string | undefined;
        host.stageTranscriptPreviewReadyUrl = (url: string) => { stagedUrl = url; };
        host.executionSurfaceTabsUi = {
            selectTranscriptTab: (tab: string) => { selected.push(tab); },
        } as unknown as MobileProjectsTranscriptLiveHost['executionSurfaceTabsUi'];
        const conv: QaapAgentConversationDTO = {
            id: summary.id,
            cwd: summary.cwd,
            agentId: summary.agentId,
            title: summary.title,
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messages: [{
                id: 'u1',
                role: 'user',
                content: 'Levanta la app y abre la preview.',
                createdAt: 1,
            }],
        };
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        await (liveUi as unknown as {
            openReadyTranscriptPreviewUrl: (url: string, conversation: QaapAgentConversationDTO) => Promise<void>;
        }).openReadyTranscriptPreviewUrl('http://127.0.0.1:5173/', conv);

        expect(stagedUrl).to.contain('5173');
        expect(selected).to.deep.equal([]);
        expect(host.transcriptOpenProject?.previewUrl).to.contain('5173');

        chatHost.remove();
        composerHost.remove();
    });

    it('openReadyTranscriptPreviewUrl never reopens a preview the user closed, whatever URL form arrives', async () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        const project = { id: 'vitesse-closed', name: 'vitesse-closed', status: 'working' } as import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectEntry;
        const summary = {
            id: 'conv-closed',
            cwd: '/tmp/vitesse-closed',
            agentId: 'qaiq',
            title: 'Preview',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        host.transcriptOpenProject = project;
        host.transcriptOpenSummary = summary;
        host.transcriptOpenSummaryId = summary.id;
        const selected: string[] = [];
        const staged: string[] = [];
        host.stageTranscriptPreviewReadyUrl = (url: string) => { staged.push(url); };
        host.executionSurfaceTabsUi = {
            selectTranscriptTab: (tab: string) => { selected.push(tab); },
        } as unknown as MobileProjectsTranscriptLiveHost['executionSurfaceTabsUi'];
        const conv: QaapAgentConversationDTO = {
            id: summary.id,
            cwd: summary.cwd,
            agentId: summary.agentId,
            title: summary.title,
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messages: [{ id: 'u1', role: 'user', content: 'Levanta la app y abre la preview.', createdAt: 1 }],
        };
        const liveUi = new MobileProjectsTranscriptLiveUi(host) as unknown as {
            openReadyTranscriptPreviewUrl: (url: string, conversation: QaapAgentConversationDTO) => Promise<void>;
        };
        // The user closed the preview drawer of this project (same tab, survives F5).
        markQaapPreviewDismissedByUser('/tmp/vitesse-closed/');
        try {
            // Bootstrap state change, port poll and kickoff report the same server in different forms.
            await liveUi.openReadyTranscriptPreviewUrl('http://127.0.0.1:5173/', conv);
            await liveUi.openReadyTranscriptPreviewUrl('/qaap-preview/abc123/', conv);
            await liveUi.openReadyTranscriptPreviewUrl('http://127.0.0.1:5173/', conv);
            expect(selected).to.deep.equal([]);
            expect(staged).to.have.length(3);

            // Lifting the mark still only stages: the user opens the preview from the pill.
            clearQaapPreviewDismissedByUser('/tmp/vitesse-closed');
            await liveUi.openReadyTranscriptPreviewUrl('http://127.0.0.1:5174/', conv);
            expect(selected).to.deep.equal([]);
            expect(staged).to.have.length(4);
        } finally {
            clearQaapPreviewDismissedByUser('/tmp/vitesse-closed');
            chatHost.remove();
            composerHost.remove();
        }
    });

    it('openReadyTranscriptPreviewUrl only stages the pill when the user never asked for preview', async () => {
        const chatHost = document.createElement('div');
        const composerHost = document.createElement('div');
        document.body.append(chatHost, composerHost);
        const host = createHost(chatHost, composerHost);
        host.transcriptOpenProject = { id: 'json-server', name: 'json-server', status: 'working' } as import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectEntry;
        host.transcriptOpenSummary = {
            id: 'conv-silent',
            cwd: '/tmp/json-server',
            agentId: 'qaiq',
            title: 'Silent',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        const selected: string[] = [];
        host.executionSurfaceTabsUi = {
            selectTranscriptTab: (tab: string) => { selected.push(tab); },
        } as unknown as MobileProjectsTranscriptLiveHost['executionSurfaceTabsUi'];
        const conv: QaapAgentConversationDTO = {
            id: 'conv-silent',
            cwd: '/tmp/json-server',
            agentId: 'qaiq',
            title: 'Silent',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messages: [{
                id: 'a1',
                role: 'agent',
                content: 'Dev server running at http://localhost:3000/',
                createdAt: 2,
            }],
        };
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        await (liveUi as unknown as {
            openReadyTranscriptPreviewUrl: (url: string, conversation: QaapAgentConversationDTO) => Promise<void>;
        }).openReadyTranscriptPreviewUrl('http://127.0.0.1:3000/', conv);

        expect(selected).to.deep.equal([]);

        chatHost.remove();
        composerHost.remove();
    });

    describe('turn-settle preview relaunch', () => {

        const project = {
            id: 'p-relaunch',
            name: 'Relaunch',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        } as unknown as MobileProjectEntry;
        const summary = {
            id: 'conv-relaunch',
            cwd: '/tmp/relaunch',
            agentId: 'codex',
            title: 'Relaunch',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
        } as QaapAgentConversationSummaryDTO;
        const settledConv = {
            id: 'conv-relaunch',
            cwd: '/tmp/relaunch',
            agentId: 'codex',
            title: 'Relaunch',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 2,
            messages: [],
        } as unknown as QaapAgentConversationDTO;

        /** Builds a live UI whose settle path is observable; `onRequest` mimics the request's flag handling. */
        function settleFixture(options: {
            pending: boolean;
            running?: boolean;
            suppressed?: boolean;
            status?: QaapAgentConversationDTO['status'];
            bootstrapPhase?: string;
            onRequest?: (host: MobileProjectsTranscriptLiveHost) => void;
        }): { liveUi: MobileProjectsTranscriptLiveUi; host: MobileProjectsTranscriptLiveHost; requests: Array<{ allowAgentFallback?: boolean }>; composerRefreshes: () => number } {
            const chatHost = document.createElement('div');
            const composerHost = document.createElement('div');
            document.body.append(chatHost, composerHost);
            const host = createHost(chatHost, composerHost);
            host.transcriptOpenSummaryId = summary.id;
            host.transcriptOpenProject = project;
            host.transcriptOpenSummary = summary;
            host.transcriptLastConv = options.status ? { ...settledConv, status: options.status } : settledConv;
            let composerRefreshCount = 0;
            host.transcriptStickyComposerUi = {
                refreshComposerActivityStack: () => { composerRefreshCount += 1; },
            } as unknown as MobileProjectsTranscriptLiveHost['transcriptStickyComposerUi'];
            host.transcriptHeaderUi = {
                refreshTranscriptExecutionChrome: () => undefined,
            } as unknown as MobileProjectsTranscriptLiveHost['transcriptHeaderUi'];
            host.transcriptPreviewRequestPending = options.pending;
            host.transcriptPreviewRequestRunning = options.running ?? false;
            host.transcriptPreviewSuppressedByUser = options.suppressed ?? false;
            const requests: Array<{ allowAgentFallback?: boolean }> = [];
            host.requestTranscriptPreview = async (_project, _summary, requestOptions) => {
                requests.push({ allowAgentFallback: requestOptions?.allowAgentFallback });
                options.onRequest?.(host);
            };
            const liveUi = new MobileProjectsTranscriptLiveUi(host);
            (liveUi as unknown as { refreshTranscriptPreviewOffer: () => Promise<void> }).refreshTranscriptPreviewOffer = async () => undefined;
            if (options.bootstrapPhase) {
                // After construction: only the settle decision reads the phase.
                host.projectBootstrap = { phase: options.bootstrapPhase } as unknown as MobileProjectsTranscriptLiveHost['projectBootstrap'];
            }
            return { liveUi, host, requests, composerRefreshes: () => composerRefreshCount };
        }

        it('relaunches the detection once when the agent fallback turn settles without a URL', async () => {
            const fixture = settleFixture({
                pending: true,
                // Like the real request: the agent turn already ran and the no-command branch clears the pending flag.
                onRequest: host => { host.transcriptPreviewRequestPending = false; },
            });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();
            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([{ allowAgentFallback: false }]);
            expect(fixture.host.transcriptPreviewRequestPending).to.equal(false);
        });

        it('does not relaunch when no preview request is pending', async () => {
            const fixture = settleFixture({ pending: false });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([]);
        });

        it('does not relaunch a request that is still running', async () => {
            const fixture = settleFixture({ pending: true, running: true });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([]);
        });

        it('does not relaunch after the user stopped the preview, and releases the chip', async () => {
            const fixture = settleFixture({ pending: true, suppressed: true });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([]);
            expect(fixture.host.transcriptPreviewRequestPending).to.equal(false);
        });

        it('clears a chat preview request when the turn failed instead of spinning forever', async () => {
            const fixture = settleFixture({ pending: true, status: 'failed' });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([]);
            expect(fixture.host.transcriptPreviewRequestPending).to.equal(false);
            expect(fixture.host.transcriptPreviewRequestRunning).to.equal(false);
            expect(fixture.composerRefreshes()).to.equal(1);
        });

        it('clears an agent-fallback request (pending + running) when its turn failed', async () => {
            const fixture = settleFixture({ pending: true, running: true, status: 'failed', bootstrapPhase: 'ready-to-run' });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.host.transcriptPreviewRequestPending).to.equal(false);
            expect(fixture.host.transcriptPreviewRequestRunning).to.equal(false);
        });

        it('keeps the chip after a failed turn while the bootstrap is actively starting the app', async () => {
            const fixture = settleFixture({ pending: true, running: true, status: 'failed', bootstrapPhase: 'starting' });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.host.transcriptPreviewRequestPending).to.equal(true);
            expect(fixture.host.transcriptPreviewRequestRunning).to.equal(true);
        });

        it('does not act on a visual settle while the backend turn is still streaming', async () => {
            const fixture = settleFixture({ pending: true, status: 'streaming' });

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([]);
            expect(fixture.host.transcriptPreviewRequestPending).to.equal(true);
        });

        it('does not also run kickoffTranscriptDevPreviewBootstrap when settle already relaunched via requestTranscriptPreview', async () => {
            const fixture = settleFixture({
                pending: true,
                onRequest: host => { host.transcriptPreviewRequestRunning = true; },
            });
            fixture.host.transcriptLastConv = {
                ...settledConv,
                messages: [{ id: 'u1', role: 'user', content: 'levanta la app', createdAt: 1 }],
            };
            let kickoffCalls = 0;
            (fixture.liveUi as unknown as { kickoffTranscriptDevPreviewBootstrap: () => void }).kickoffTranscriptDevPreviewBootstrap = () => {
                kickoffCalls += 1;
            };

            await fixture.liveUi.finalizeTranscriptDevPreviewAfterSettle();

            expect(fixture.requests).to.deep.equal([{ allowAgentFallback: false }]);
            expect(kickoffCalls).to.equal(0);
        });
    });
});
