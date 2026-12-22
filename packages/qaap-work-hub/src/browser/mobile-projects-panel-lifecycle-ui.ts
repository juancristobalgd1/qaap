// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { workHubSettingsSectionQuery } from '../common/qaap-work-hub-surface-redirects';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { prefillStickyComposerInput } from '@theia/qaap-composer/lib/browser/mobile-projects-transcript-sticky-composer-helpers';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import type { QaapSidebarNoticeService } from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';
import { QaapAgentSignInNoticeSource } from './qaap-agent-signin-notice-source';
import { ChatService } from '@theia/ai-chat';
import { dismissQaapAccountMenu } from './qaap-workbench-account-menu';
import { isPreviewOnlyConversationChange } from '@theia/qaap-shared-core/lib/common/qaap-conversation-change';
import { markQaapBootMilestone } from '@theia/qaap-shared-core/lib/browser/qaap-boot-marks';
import { renderQaapAccountAvatarVisual } from './qaap-account-avatar-visual';
import {
    hasMobileProjectsLeftLanding,
    setMobileLandingHubListChrome,
    setMobileWorkHubComposerHeaderChrome,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { isWorkingAgentsExpandPinnedOpen } from '@theia/qaap-composer/lib/browser/qaap-sticky-composer-working-agents-popover';
import type { QaapComposerSurface } from '@theia/qaap-composer/lib/common/qaap-composer-surface';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import type { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import type { MobileProjectsUnreadTrackerUi } from './mobile-projects-unread-tracker-ui';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { MobileProjectEntry, MobileProjectFilter, MobileProjectsHubView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileOpenRepositoryDialog } from './mobile-open-repository-dialog';
import type { MobileWorkHubInboxStream } from './mobile-work-hub-inbox-stream';
import type { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';
import type { TranscriptWorkspaceSurfacesCache } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-workspace-surfaces-cache';
import type { MobileProjectsTranscriptComposerUi } from '@theia/qaap-composer/lib/browser/mobile-projects-transcript-composer-ui';
import type { MobileProjectsTranscriptLiveUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-live-ui';
import type { MobileProjectsTranscriptSheetUi } from './mobile-projects-transcript-sheet-ui';
import type { QaapWorkHubPreviewLiveClient } from './qaap-work-hub-preview-live-client';

/** Panel surface for show/hide/dispose and live subscription wiring. */
export interface MobileProjectsPanelLifecycleHost {
    visible: boolean;
    homeMode: boolean;
    hubView: MobileProjectsHubView;
    tasksHubSurface: QaapComposerSurface;
    filter: MobileProjectFilter;
    projects: MobileProjectEntry[];
    transcriptSheet: HTMLElement | undefined;
    transcriptChatHost: HTMLElement | undefined;
    transcriptLastConv: QaapAgentConversationDTO | undefined;
    agentsHubInlineActive: boolean;
    transcriptOpenSummaryId: string | undefined;
    tasksFirstLoadPending: boolean;
    tasksFirstLoadFallback: number | undefined;
    inboxPullRequests: QaapGithubPullRequestSummary[];
    inboxPullRequestsLoaded: boolean;
    chatServiceRefreshHandle: number | undefined;
    chatSessionModelDisposables: Map<string, Disposable>;
    chatSessionProjectIds: Map<string, string>;
    sessionsSidebar: MobileWorkHubSessionsSidebar | undefined;
    stickyComposerFabLiftObserver: ResizeObserver | undefined;
    openRepoDialog: MobileOpenRepositoryDialog | undefined;
    root: HTMLElement;
    accountAvatar: HTMLElement;
    accountBtn: HTMLButtonElement;
    dragDismissDispose: Disposable;
    pullToRefreshDispose: Disposable;
    activeTasksDispose: Disposable;
    conversationsDispose: Disposable;
    inboxStreamDispose: Disposable;
    chatServiceDispose: Disposable;
    transcriptWorkspaceSurfaces: TranscriptWorkspaceSurfacesCache;
    transcriptFollowUpQueue?: import('@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue').TranscriptFollowUpQueue;
    onDocumentPointerDown: (ev: PointerEvent) => void;
    onAuthSessionChanged: () => void;
    onAccountClick: () => void;
    activeTasks: MobileProjectsActiveTasks | undefined;
    conversations: MobileProjectsConversations | undefined;
    /** Notices of the sessions sidebar footer. */
    sidebarNotices?: QaapSidebarNoticeService;
    stickyComposerPinnedAgentId?: string;
    stickyComposerAgentsUi?: { isAgentDisconnected(agentId: string | undefined): boolean; isAgentNotInstalled(agentId: string | undefined): boolean };
    openAgentSignInTerminal?(agentId?: string): void;
    inboxStream: MobileWorkHubInboxStream | undefined;
    chatService: ChatService | undefined;
    projectsService: MobileProjectsService;
    delegate: { onDismiss(): void };
    transcriptComposerUi: MobileProjectsTranscriptComposerUi;
    transcriptLiveUi: MobileProjectsTranscriptLiveUi;
    transcriptSheetUi: MobileProjectsTranscriptSheetUi;
    conversationFlags?: MobileProjectsConversationFlags;
    unreadTrackerUi?: MobileProjectsUnreadTrackerUi;
    previewLiveClient?: QaapWorkHubPreviewLiveClient;

    closeCardMenu(): void;
    stickyComposerSheetsUi: import('@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-sheets-ui').MobileProjectsStickyComposerSheetsUi;
    workHubSearchUi: import('./mobile-projects-work-hub-search-ui').MobileProjectsWorkHubSearchUi;
    chatServiceSummariesUi: import('./mobile-projects-chat-service-summaries-ui').MobileProjectsChatServiceSummariesUi;
    disposeTranscriptTerminalSlides(): void;
    detachDiffReviewWidget(): void;
    ensureOverlayUi(): { team: { renderTeamSection(host: HTMLElement, conv: QaapAgentConversationDTO): void } };
    hubQueryUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-hub-query-ui').MobileProjectsHubQueryUi;
    refreshDiffHubView(): Promise<void>;
    refreshTasksHubApprovals(forceRender?: boolean): void;
    refreshInboxPullRequests(projects?: MobileProjectEntry[], force?: boolean): Promise<void>;
    render(): void;
    renderList(): void;
    scheduleRenderList(): void;
    renderSubtitle(): void;
    renderFilters(): void;
    stickyComposerRenderUi: import('@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-render-ui').MobileProjectsStickyComposerRenderUi;
    syncLandingHubListChrome(): void;
    markTasksFirstLoadComplete(render: boolean): void;
    maybeInstallWorkHubPerfProbe(): void;
    shouldSkipFullRenderListOnConversationTick(): boolean;
    shouldUseAgentsHubLanding(): boolean;
    isAgentsHubExecutionSurfaceReady(): boolean;
    ensureAgentsHubExecutionShellRendered(): void;
    refreshWorkHubConversationChrome(): void;
    /** "Until done" pill + header chip for the open conversation. */
    refreshGoalLoopChrome?(): void;
    patchWorkHubConversationRowInPlace(conversationId: string): void;
    /** Bumps the project's lastActiveAt to now and re-sorts projects so the most recent is on top. */
    touchProjectActivityByConversationId(conversationId: string): void;
    mergeInboxPullRequests(polled: QaapGithubPullRequestSummary[]): QaapGithubPullRequestSummary[];
    updateTasksAttentionChrome(): void;
    cardMenuUi: import('./mobile-projects-card-menu-ui').MobileProjectsCardMenuUi;
    syncWorkHubProjectSkillRoots(): void;
    /** Desktop ↔ cloud handoff; unavailable off the desktop app (`doc/qaap-cloud-handoff.md`). */
    cloudHandoff?: import('@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service').QaapCloudHandoffService;
    readonly transcriptStickyComposerUi?: { syncTranscriptCloudHandoff(): void };
    openPreferencesSheet?: (query?: string) => Promise<void>;
    /** Repaints the new-task "This Mac | Cloud" chip. */
    syncCloudHandoffNewTaskChip?(): void;
}

export class MobileProjectsPanelLifecycleUi {
    constructor(protected readonly host: MobileProjectsPanelLifecycleHost) { }

    updateAccountAvatar(): void {
        renderQaapAccountAvatarVisual(this.host.accountAvatar, { titleTarget: this.host.accountBtn });
    }

    dispose(): void {
        // Ends the live-view watch of a task on a computer, so no renewal timer outlives the panel.
        this.host.cloudHandoff?.disposeRemoteControl();
        dismissQaapAccountMenu();
        window.clearTimeout(this.host.tasksFirstLoadFallback);
        window.removeEventListener('qaap-auth-session-changed', this.host.onAuthSessionChanged);
        this.host.accountBtn.removeEventListener('click', this.host.onAccountClick);
        this.host.cardMenuUi.closeCardMenu();
        this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.host.transcriptComposerUi.closeTranscriptComposerSheets();
        this.host.dragDismissDispose.dispose();
        this.host.dragDismissDispose = Disposable.NULL;
        this.host.pullToRefreshDispose.dispose();
        this.host.pullToRefreshDispose = Disposable.NULL;
        this.host.activeTasksDispose.dispose();
        this.host.activeTasksDispose = Disposable.NULL;
        this.host.conversationsDispose.dispose();
        this.host.conversationsDispose = Disposable.NULL;
        this.host.inboxStreamDispose.dispose();
        this.host.inboxStreamDispose = Disposable.NULL;
        this.host.chatServiceDispose.dispose();
        this.host.chatServiceDispose = Disposable.NULL;
        this.host.previewLiveClient?.dispose();
        this.disposeChatSessionModelListeners();
        this.host.transcriptSheetUi.closeTranscriptSheet();
        if (this.host.sessionsSidebar) {
            this.host.sessionsSidebar.hide({ persistDesktopCollapse: false });
            this.host.sessionsSidebar.node.remove();
            this.host.sessionsSidebar = undefined;
        }
        this.host.disposeTranscriptTerminalSlides();
        this.host.transcriptWorkspaceSurfaces.disposeAll();
        this.host.stickyComposerFabLiftObserver?.disconnect();
        this.host.stickyComposerFabLiftObserver = undefined;
        this.host.detachDiffReviewWidget();
        setMobileLandingHubListChrome(false);
        setMobileWorkHubComposerHeaderChrome(false);
    }

    async show(options?: { preferredHubView?: MobileProjectsHubView }): Promise<void> {
        const startedAt = typeof performance !== 'undefined' ? performance.now() : 0;
        const firstShow = !this.host.visible;
        this.host.filter = this.host.projectsService.getFilter();
        this.host.tasksHubSurface = 'task';
        if (options?.preferredHubView !== undefined) {
            this.host.hubView = this.host.hubQueryUi.redirectHubView(options.preferredHubView);
            this.host.projectsService.setHubView(this.host.hubView);
        } else if (!this.host.visible) {
            const storedHubView = this.host.projectsService.getHubView();
            if (this.host.homeMode && !hasMobileProjectsLeftLanding()) {
                this.host.hubView = this.host.hubQueryUi.redirectHubView(storedHubView);
                this.host.projectsService.setHubView(this.host.hubView);
            } else {
                this.host.hubView = this.host.hubQueryUi.redirectHubView(storedHubView);
            }
        }
        this.host.visible = true;
        this.host.root.hidden = false;
        this.host.root.setAttribute('aria-hidden', 'false');
        this.host.root.classList.add('theia-mod-visible');
        if (firstShow && this.host.projects.length === 0) {
            const cachedProjects = this.host.projectsService.peekCachedProjects();
            if (cachedProjects.length > 0) {
                this.host.projects = cachedProjects;
                this.host.syncWorkHubProjectSkillRoots();
            }
        }
        this.host.render();
        this.ensureVisibleAgentsHubShell();
        if (firstShow && this.host.homeMode) {
            markQaapBootMilestone('landing-rendered');
        }
        document.addEventListener('pointerdown', this.host.onDocumentPointerDown, true);
        this.updateAccountAvatar();
        this.startVisibleHubServices();
        this.host.previewLiveClient?.start();
        this.subscribeToActiveTasks();
        this.host.syncLandingHubListChrome();
        this.host.maybeInstallWorkHubPerfProbe();
        this.reportFirstShowTiming(startedAt, firstShow);
        this.schedulePrimeVisiblePanelData(firstShow);
    }

    protected reportFirstShowTiming(startedAt: number, firstShow: boolean): void {
        if (!firstShow || !startedAt || typeof performance === 'undefined') {
            return;
        }
        const elapsed = Math.round(performance.now() - startedAt);
        if (elapsed > 50) {
            console.debug(`[qaap-mobile-shell] Work Hub first show painted in ${elapsed}ms`);
        }
    }

    protected schedulePrimeVisiblePanelData(afterFirstPaint: boolean): void {
        if (!afterFirstPaint || typeof window === 'undefined') {
            void this.primeVisiblePanelData();
            return;
        }
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
                void this.primeVisiblePanelData();
            });
        });
    }

    protected startVisibleHubServices(): void {
        if (this.host.hubView === 'diff') {
            void this.host.refreshDiffHubView();
        }
        if (this.host.hubView === 'tasks') {
            this.host.conversations?.start();
            this.host.activeTasks?.start();
            this.host.refreshTasksHubApprovals(false);
        }
        if (this.host.hubView === 'review') {
            this.host.conversations?.start();
            this.host.inboxStream?.start();
            this.subscribeToInboxStream();
            void this.host.refreshInboxPullRequests(undefined, true);
        }
    }

    protected async primeVisiblePanelData(): Promise<void> {
        try {
            const projects = await this.host.projectsService.loadProjects();
            if (!this.host.visible) {
                return;
            }
            this.host.projects = projects;
            await Promise.all([
                this.host.conversations?.refreshTheiaChatSessionsForProjects(projects) ?? Promise.resolve(),
                this.host.chatServiceSummariesUi.refreshChatServiceSessionSummaries(),
            ]);
            if (!this.host.visible) {
                return;
            }
            this.host.filter = this.host.projectsService.getFilter();
            this.host.render();
            this.ensureVisibleAgentsHubShell();
            this.updateAccountAvatar();
            this.host.syncLandingHubListChrome();
            this.host.syncWorkHubProjectSkillRoots();
        } catch (err) {
            console.warn('[qaap-mobile-shell] Failed to prime Work Hub data:', err);
        }
    }

    protected ensureVisibleAgentsHubShell(): void {
        if (!this.host.visible
            || !this.host.homeMode
            || this.host.hubView !== 'tasks'
            || !this.host.shouldUseAgentsHubLanding()
            || this.host.isAgentsHubExecutionSurfaceReady()) {
            return;
        }
        this.host.ensureAgentsHubExecutionShellRendered();
    }

    hide(): void {
        if (!this.host.visible) {
            return;
        }
        this.host.cardMenuUi.closeCardMenu();
        dismissQaapAccountMenu();
        this.host.workHubSearchUi.closeWorkHubSearchQuickPick();
        this.host.openRepoDialog?.hide();
        document.removeEventListener('pointerdown', this.host.onDocumentPointerDown, true);
        this.host.activeTasksDispose.dispose();
        this.host.activeTasksDispose = Disposable.NULL;
        this.host.conversationsDispose.dispose();
        this.host.conversationsDispose = Disposable.NULL;
        this.host.inboxStreamDispose.dispose();
        this.host.inboxStreamDispose = Disposable.NULL;
        this.host.chatServiceDispose.dispose();
        this.host.chatServiceDispose = Disposable.NULL;
        this.host.previewLiveClient?.stop();
        this.disposeChatSessionModelListeners();
        this.host.transcriptSheetUi.closeTranscriptSheet();
        this.host.visible = false;
        this.host.root.hidden = true;
        this.host.root.setAttribute('aria-hidden', 'true');
        this.host.root.classList.remove('theia-mod-visible');
        this.host.syncLandingHubListChrome();
        setMobileWorkHubComposerHeaderChrome(false);
    }

    dismissPanelIfSheet(): void {
        if (this.host.homeMode) {
            return;
        }
        this.hide();
        this.host.delegate.onDismiss();
    }

    subscribeToActiveTasks(): void {
        this.host.activeTasksDispose.dispose();
        this.host.conversationsDispose.dispose();
        this.host.chatServiceDispose.dispose();
        if (this.host.activeTasks) {
            this.host.activeTasksDispose = this.host.activeTasks.onDidChange(() => {
                if (this.host.visible && this.host.transcriptSheet && this.host.transcriptChatHost && this.host.transcriptLastConv) {
                    this.host.ensureOverlayUi().team.renderTeamSection(this.host.transcriptChatHost, this.host.transcriptLastConv);
                }
                if (this.host.visible && this.host.hubQueryUi.isTasksHubView()) {
                    if (this.host.shouldSkipFullRenderListOnConversationTick()) {
                        this.host.refreshWorkHubConversationChrome();
                        return;
                    }
                    this.host.scheduleRenderList();
                } else if (this.host.visible && !this.host.transcriptSheet) {
                    void this.applyActiveTasksRefresh();
                }
            });
        }
        if (this.host.conversations) {
            this.host.conversations.warmLiveTransport();
            if (this.host.tasksFirstLoadPending && this.host.tasksFirstLoadFallback === undefined) {
                this.host.tasksFirstLoadFallback = window.setTimeout(() => this.host.markTasksFirstLoadComplete(true), 5000);
            }
            const conversationUpdates = new DisposableCollection(
                this.host.conversations.onDidChangeDetail(change => {
                    // Before any row repaint: a tick for the conversation on screen is already read.
                    this.host.unreadTrackerUi?.syncOpenConversationRead(change.conversationId);
                    this.host.markTasksFirstLoadComplete(false);
                    // A handoff change (a task moving to a computer) starts or stops the open transcript's watch at once.
                    this.host.cloudHandoff?.refreshWatch();
                    // The sessions sidebar lists every task whatever the hub surface below shows
                    // (a task finishing in the background must repaint its status and dot now).
                    if (this.host.sessionsSidebar?.isVisible()) {
                        this.host.sessionsSidebar.scheduleRefreshList();
                    }
                    if (this.host.visible && change.changedFields?.includes('goalLoop')) {
                        // Goal loop phase changes arrive without transcript traffic (verify /
                        // evaluate run between turns) — patch the pill and chip directly.
                        this.host.refreshGoalLoopChrome?.();
                    }
                    if (change.kind === 'document_loaded') {
                        if (this.host.transcriptOpenSummaryId === change.conversationId) {
                            this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
                        }
                        // Working DETAIL (and pill chrome) stay mounted over transcript overlays
                        // where isTasksHubView() is false — still refresh when the expand is open.
                        if (this.host.visible && (
                            this.host.hubQueryUi.isTasksHubView()
                            || isWorkingAgentsExpandPinnedOpen()
                        )) {
                            this.host.refreshWorkHubConversationChrome();
                        }
                        return;
                    }
                    const previewOnlyDelta = isPreviewOnlyConversationChange(change);
                    if (this.host.visible && this.host.hubQueryUi.isTasksHubView()) {
                        if (this.host.shouldSkipFullRenderListOnConversationTick()
                            || previewOnlyDelta) {
                            this.host.refreshWorkHubConversationChrome();
                            // A preview-only tick still advances the streaming card's progress ring and
                            // activity label. When the inbox is actually on screen (no transcript
                            // covering it), patch just that one row in place instead of leaving it
                            // frozen until a non-preview tick arrives — the minimal DOM touch for the
                            // change. Skipped when a transcript is open, since the rows are hidden.
                            if (previewOnlyDelta
                                && change.conversationId
                                && !this.host.shouldSkipFullRenderListOnConversationTick()) {
                                this.host.patchWorkHubConversationRowInPlace(change.conversationId);
                            }
                            this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
                            return;
                        }
                        this.host.scheduleRenderList();
                        if (this.host.agentsHubInlineActive && this.host.transcriptOpenSummaryId) {
                            this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
                        }
                    } else if (this.host.visible && isWorkingAgentsExpandPinnedOpen()) {
                        // Transcript overlay / non-tasks surface: keep Working DETAIL activity live.
                        this.host.updateTasksAttentionChrome();
                    } else if (this.host.visible && !this.host.transcriptSheet) {
                        void this.applyActiveTasksRefresh();
                    }
                }),
                this.host.conversations.onDidReceiveMessage(payload => {
                    this.host.transcriptLiveUi.handleTranscriptSseMessage(payload);
                }),
                this.host.conversations.onDidReceiveTransportActivity(() => {
                    // Heartbeat/pong: the connection is alive even if no message arrived — keep the
                    // stream-health clock fresh so a slow model never shows "live connection dropped".
                    this.host.transcriptLiveUi.touchTranscriptTransportEvent();
                }),
                this.host.conversations.onDidReconnectTransport(() => {
                    this.host.transcriptLiveUi.handleTranscriptTransportReconnected();
                }),
                this.host.conversations.onDidReceivePendingQueue(payload => {
                    if (payload.type === 'pending-drained') {
                        const drainedIds = new Set<string>([
                            ...(payload.drainedMessageIds ?? []),
                            ...(payload.drainedClientMessageIds ?? []),
                        ]);
                        if (drainedIds.size > 0) {
                            this.host.transcriptFollowUpQueue?.pruneByIds(payload.conversationId, drainedIds);
                        }
                    }
                    if (this.host.transcriptOpenSummaryId === payload.conversationId) {
                        if (typeof this.host.transcriptLiveUi.handleTranscriptPendingQueueEvent === 'function') {
                            this.host.transcriptLiveUi.handleTranscriptPendingQueueEvent(payload);
                        } else {
                            this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
                        }
                    }
                }),
            );
            if (this.host.conversationFlags) {
                conversationUpdates.push(this.host.conversationFlags.onDidChange(id => this.refreshConversationFlagChrome(id)));
            }
            const cloudHandoff = this.host.cloudHandoff;
            if (cloudHandoff) {
                cloudHandoff.setLinkSettingsOpener(() => this.host.openPreferencesSheet?.(workHubSettingsSectionQuery('cloud-devices')));
                // "Ask the agent to remove them": only into the composer of that very conversation, never sent.
                cloudHandoff.setComposerPrefiller((conversationId, text) => this.host.transcriptOpenSummaryId === conversationId
                    && prefillStickyComposerInput(MobileSnackbar.findVisibleStickyComposer(document), text));
                conversationUpdates.push(cloudHandoff.onDidChange(id => this.refreshCloudHandoffChrome(id)));
            }
            // Harnesses the user relies on that lost their session: a warning in the sidebar footer, while this panel lives.
            const sidebarNotices = this.host.sidebarNotices;
            const conversations = this.host.conversations;
            if (sidebarNotices && conversations) {
                const signInSource = new QaapAgentSignInNoticeSource({
                    selectedAgentId: () => this.host.stickyComposerPinnedAgentId,
                    conversations: () => conversations.listAllSummaries(),
                    isDisconnected: agentId => this.host.stickyComposerAgentsUi?.isAgentDisconnected(agentId) === true,
                    isNotInstalled: agentId => this.host.stickyComposerAgentsUi?.isAgentNotInstalled(agentId) === true,
                    labelOf: agentId => resolveAgentDisplayLabel(agentId),
                    signIn: agentId => this.host.openAgentSignInTerminal?.(agentId),
                }, this.host.root.ownerDocument.defaultView);
                conversationUpdates.push(signInSource);
                conversationUpdates.push(sidebarNotices.registerSource(signInSource));
            }
            this.host.conversationsDispose = conversationUpdates;
        }
        this.subscribeToChatServiceSessions();
        this.subscribeToInboxStream();
    }

    /**
     * A handoff transfer started or ended (`conversationId`), or availability / the link changed (`undefined`): repaint
     * the banner and composer, refetch the open conversation once its transfer ended, and repaint the sidebar rows.
     */
    protected refreshCloudHandoffChrome(conversationId: string | undefined): void {
        this.host.transcriptStickyComposerUi?.syncTranscriptCloudHandoff();
        this.host.syncCloudHandoffNewTaskChip?.();
        if (!this.host.visible) {
            return;
        }
        if (conversationId && this.host.transcriptOpenSummaryId === conversationId) {
            void this.host.transcriptLiveUi.refreshOpenTranscriptConversation({ forcePoll: true, bypassCache: true });
        }
        this.host.sessionsSidebar?.refreshList({ force: true });
        this.host.scheduleRenderList();
    }

    /** Read marks and priority/pause flags only change row chrome: repaint it right away. */
    protected refreshConversationFlagChrome(conversationId: string): void {
        if (!this.host.visible) {
            return;
        }
        this.host.patchWorkHubConversationRowInPlace(conversationId);
        if (!this.host.shouldSkipFullRenderListOnConversationTick()) {
            this.host.scheduleRenderList();
        }
        this.host.refreshWorkHubConversationChrome();
        // The sessions sidebar paints its own rows (fingerprint includes the unread state): without
        // this, a task stayed dotted after opening it and moving to another until the next reload.
        this.host.sessionsSidebar?.refreshList();
    }

    subscribeToInboxStream(): void {
        this.host.inboxStreamDispose.dispose();
        if (!this.host.inboxStream) {
            this.host.inboxStreamDispose = Disposable.NULL;
            return;
        }
        this.host.inboxStreamDispose = this.host.inboxStream.onDidChange(() => {
            const sidebarPullRequestsOpen = this.host.sessionsSidebar?.isPullRequestsVisible() === true;
            if (!this.host.visible || (!sidebarPullRequestsOpen && this.host.hubView !== 'review') || this.host.transcriptSheet) {
                return;
            }
            this.host.inboxPullRequests = this.host.mergeInboxPullRequests(this.host.inboxPullRequests);
            this.host.inboxPullRequestsLoaded = true;
            if (sidebarPullRequestsOpen) {
                this.host.sessionsSidebar?.refreshList({ force: true });
                this.host.renderList();
            } else {
                this.host.scheduleRenderList();
            }
        });
    }

    subscribeToChatServiceSessions(): void {
        if (!this.host.chatService) {
            this.host.chatServiceDispose = Disposable.NULL;
            return;
        }
        const disposables = new DisposableCollection();
        disposables.push(this.host.chatService.onSessionEvent(() => {
            this.trackChatServiceSessionModels();
            this.scheduleChatServiceRefresh();
        }));
        this.host.chatServiceDispose = disposables;
        this.trackChatServiceSessionModels();
    }

    trackChatServiceSessionModels(): void {
        if (!this.host.chatService) {
            return;
        }
        const liveIds = new Set(this.host.chatService.getSessions().map(session => session.id));
        for (const [sessionId, disposable] of [...this.host.chatSessionModelDisposables]) {
            if (!liveIds.has(sessionId)) {
                disposable.dispose();
                this.host.chatSessionModelDisposables.delete(sessionId);
                this.host.chatSessionProjectIds.delete(sessionId);
            }
        }
        for (const session of this.host.chatService.getSessions()) {
            if (this.host.chatSessionModelDisposables.has(session.id)) {
                continue;
            }
            this.host.chatSessionModelDisposables.set(session.id, session.model.onDidChange(() => {
                this.scheduleChatServiceRefresh();
            }));
        }
    }

    disposeChatSessionModelListeners(): void {
        if (this.host.chatServiceRefreshHandle !== undefined) {
            window.clearTimeout(this.host.chatServiceRefreshHandle);
            this.host.chatServiceRefreshHandle = undefined;
        }
        for (const disposable of this.host.chatSessionModelDisposables.values()) {
            disposable.dispose();
        }
        this.host.chatSessionModelDisposables.clear();
    }

    scheduleChatServiceRefresh(): void {
        if (this.host.transcriptSheet || !this.host.visible || this.host.chatServiceRefreshHandle !== undefined) {
            return;
        }
        this.host.chatServiceRefreshHandle = window.setTimeout(() => {
            this.host.chatServiceRefreshHandle = undefined;
            void this.applyActiveTasksRefresh();
        }, 120);
    }

    async applyActiveTasksRefresh(): Promise<void> {
        if (this.host.transcriptSheet) {
            return;
        }
        try {
            this.host.projects = await this.host.projectsService.loadProjects();
            await this.host.conversations?.refreshTheiaChatSessionsForProjects(this.host.projects);
            await this.host.chatServiceSummariesUi.refreshChatServiceSessionSummaries();
            this.host.renderSubtitle();
            this.host.renderFilters();
            this.host.scheduleRenderList();
            this.host.stickyComposerRenderUi.renderStickyComposer();
        } catch {
            /* a transient load failure must not break the live view */
        }
    }
}
