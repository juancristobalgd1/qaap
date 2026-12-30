// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Event as TheiaEvent } from '@theia/core/lib/common/event';
import { Disposable } from '@theia/core/lib/common/disposable';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageDTO,
    type QaapAgentMessageSegmentDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    type QaapAgentApprovalRequestDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type {
    ConversationLiveMessageEvent,
    ConversationPendingQueueEvent,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { findTranscriptToolApproval } from '../common/qaap-transcript-approval-inline';
import {
    removeTranscriptPendingApprovalHosts,
} from './qaap-transcript-inline-approval-ui';
import type { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import {
    buildConversationTranscriptFingerprint,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { type TranscriptIdleWorkHandle } from '../common/qaap-transcript-idle-scheduler';
import {
    QaapTranscriptLiveController,
    type QaapTranscriptLiveRefreshOptions,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-live-controller';
import { QaapTranscriptRefetchThrottle } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-refetch-throttle';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsTranscriptMessagesUi } from './mobile-projects-transcript-messages-ui';
import type { MobileProjectsTranscriptUi } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-ui';
import type { TranscriptExecutionSurfaceTabsApi, TranscriptStickyComposerApi } from './qaap-transcript-host-contracts';
import type { MobileProjectsTranscriptHeaderUi } from './mobile-projects-transcript-header-ui';
import { QaapAgUiTranscriptLiveBridge } from './qaap-ag-ui-transcript-live-bridge';
import { applyCachedTranscriptOnOpenExtracted, doRefreshOpenTranscriptConversationExtracted, isTrustedOpenTranscriptCache, reconcileConversationListSummaryExtracted, refreshOpenTranscriptConversationExtracted, renderOpenTranscriptPlaceholderExtracted, resolveOpenTranscriptConversationExtracted, scheduleTranscriptConversationRefreshExtracted } from './mobile-projects-transcript-live-ui-activity';
import { applyOptimisticConversationCancelExtracted, applyOptimisticRunCancelExtracted, applyOptimisticFailedTaskRetryExtracted, applyOptimisticStreamTimeoutRetryExtracted, bindOpenTranscriptThreadStoreExtracted, clearTranscriptSemanticProgressClockExtracted, ensureVisibilityResumeListenerExtracted, flushPendingSseRenderExtracted, handleTranscriptPendingQueueEventExtracted, handleTranscriptSseMessageExtracted, isActiveTranscriptNearBottomExtracted, pauseTranscriptBackgroundRendersExtracted, readOpenTranscriptRollbackSnapshotExtracted, resolveLiveSseMessageExtracted, restoreOpenTranscriptSnapshotExtracted, resyncOpenTranscriptStreamAfterTimeoutExtracted, schedulePendingSseRenderExtracted, scheduleSseDeltaResyncExtracted, seedTranscriptSemanticProgressClockExtracted, touchTranscriptSemanticProgressFromConversationExtracted } from './mobile-projects-transcript-live-ui-render';
import { onTranscriptPreviewStartStalledExtracted } from './mobile-projects-transcript-live-ui-streaming';
import { QaapPreviewStartingWatchdog } from './qaap-preview-starting-watchdog';
import { applyTranscriptSseRenderExtracted, ensureBootstrapPreviewListenerExtracted, ensureTranscriptDevPreviewWatchExtracted, finalizeTranscriptDevPreviewAfterSettleExtracted, kickoffTranscriptDevPreviewBootstrapExtracted, maybeActivateTranscriptDevPreviewExtracted, maybeReportTranscriptPreviewBootstrapFailureExtracted, maybeSyncTranscriptVisuallySettledChromeExtracted, onTranscriptUserMessageSubmittedExtracted, openReadyTranscriptPreviewUrlExtracted, resolveTranscriptRefreshContextExtracted, scheduleTranscriptComposerActivityRefreshExtracted, stopTranscriptComposerActivityRefreshExtracted, syncTranscriptConversationSettledChromeExtracted } from './mobile-projects-transcript-live-ui-streaming';
import { buildTranscriptApprovalSyncKeyExtracted, ensureTranscriptConversationRefreshExtracted, ensureTranscriptLiveControllerExtracted, findTranscriptToolSegmentExtracted, getPendingTranscriptToolApprovalExtracted, optimisticallyDismissTranscriptApprovalExtracted, reconcileTranscriptInlineToolApprovalCardsExtracted, refreshTranscriptApprovalsExtracted, refreshTranscriptPreviewOfferExtracted, resolveReadyTranscriptPreviewUrlExtracted, resolveTranscriptPreviewPollIntervalMsExtracted, restoreOptimisticallyDismissedTranscriptApprovalExtracted, scheduleTranscriptApprovalRefreshExtracted, scheduleTranscriptPreviewOfferRefreshExtracted, scheduleTranscriptVisualVerificationPollExtracted, stopTranscriptApprovalRefreshExtracted, stopTranscriptLiveWatchExtracted, stopTranscriptPreviewOfferRefreshExtracted, stopTranscriptVisualVerificationPollExtracted, syncTranscriptPendingApprovalExtracted } from './mobile-projects-transcript-live-ui-timeline';

/** Panel surface for SSE live watch, debounced refetch, and inline approval refresh. */
export interface MobileProjectsTranscriptLiveHost {
    transcriptOpenSummaryId: string | undefined;
    transcriptOpenSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptOpenProject: MobileProjectEntry | undefined;
    transcriptLastConv: QaapAgentConversationDTO | undefined;
    transcriptConversationCache: Map<string, QaapAgentConversationDTO>;
    transcriptLastFingerprint: string | undefined;
    transcriptLastStreamProgressAt: number | undefined;
    transcriptLastSemanticProgressKey: string | undefined;
    transcriptLastTransportEventAt: number | undefined;
    transcriptLastSseDeltaAt: number | undefined;
    transcriptLastStatus: QaapAgentConversationSummaryDTO['status'] | undefined;
    transcriptScheduleRefresh: (() => void) | undefined;
    transcriptSheet: HTMLElement | undefined;
    agentsHubInlineActive: boolean;
    transcriptChatHost: HTMLElement | undefined;
    agentsHubInlineChatHost: HTMLElement | undefined;
    transcriptComposerSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptComposerHost: HTMLElement | undefined;
    transcriptComposerPrefsConvId: string | undefined;
    /** Optional: the composer's model for the open conversation (owned by the composer layer). */
    transcriptComposerAgentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel;
    /** Optional: the composer's per-conversation prefs apply (owned by the composer layer). Used to adopt a fallback model. */
    applyTranscriptComposerPrefsFromConversation?: (conv: QaapAgentConversationDTO, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO) => void;
    transcriptComposerSendRefresh: (() => void) | undefined;
    transcriptPreviewRequestPending: boolean;
    transcriptPreviewRequestRunning: boolean;
    transcriptPreviewSuppressedByUser: boolean;
    transcriptApprovalRefreshTimer: number | undefined;
    cachedAgentApprovals: import('@theia/qaap-shared-core/lib/common/qaap-agent-approval-client').QaapAgentApprovalRequestDTO[];
    projectsService: MobileProjectsService;
    conversations: MobileProjectsConversations | undefined;
    transcriptMessagesUi: MobileProjectsTranscriptMessagesUi;
    transcriptUi: MobileProjectsTranscriptUi;
    transcriptStickyComposerUi: TranscriptStickyComposerApi;
    transcriptHeaderUi: MobileProjectsTranscriptHeaderUi;
    executionSurfaceTabsUi: TranscriptExecutionSurfaceTabsApi;

    conversationsForProject(project: MobileProjectEntry): QaapAgentConversationSummaryDTO[];
    findConversationSummaryById(id: string): QaapAgentConversationSummaryDTO | undefined;
    readonly conversationsOnDidChange: TheiaEvent<void>;
    syncTranscriptPreviewFromConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        conv: QaapAgentConversationDTO,
    ): Promise<void>;
    beginTranscriptDevPreviewRequest(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void;
    /** Work Hub preview request; the turn-settle relaunch re-runs it without an agent fallback. */
    requestTranscriptPreview?(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        options?: { readonly revealPreviewTab?: boolean; readonly allowAgentFallback?: boolean; readonly automatic?: boolean; },
    ): Promise<void>;
    stageTranscriptPreviewReadyUrl(readyUrl: string): void;
    projectBootstrap?: QaapProjectBootstrapService;
    agUiFrontendTools?: import('@theia/qaap-shared-core/lib/browser/qaap-ag-ui-frontend-tool-service').QaapAgUiFrontendToolService;
    handleTranscriptStatusForAutoVerify(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        status: QaapAgentConversationSummaryDTO['status'],
    ): void;
    isPendingNewChatSummary(summary: QaapAgentConversationSummaryDTO): boolean;
    ensureTranscriptConversationRefresh(): void;
    conversationIndexUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui').MobileProjectsConversationIndexUi;
    getChatServiceConversation(summary: QaapAgentConversationSummaryDTO): Promise<QaapAgentConversationDTO | undefined>;
}

/** Coalesce bursty SSE token deltas into one paint per frame on mobile. */
export const TRANSCRIPT_SSE_COALESCE_RAF = true;
/** Debounce composer activity stack scans while the agent is still streaming. */
export const TRANSCRIPT_COMPOSER_ACTIVITY_DEBOUNCE_MS = 450;
export const TRANSCRIPT_PREVIEW_POLL_BASE_MS = 900;
export const TRANSCRIPT_PREVIEW_POLL_MAX_MS = 30_000;
/** While server-side capture runs, poll the open transcript until evidence lands. */
export const TRANSCRIPT_VISUAL_VERIFICATION_POLL_MS = 3_000;
// Cover a cold dev-server boot (up to ~180s) before the headless capture can run, so the
// skeleton chip still resolves in place on slow projects instead of stranding until reload.
export const TRANSCRIPT_VISUAL_VERIFICATION_POLL_BUDGET_MS = 180_000;

/** SSE-first live transcript watch, debounced refetch, and inline approval bar. */
export class MobileProjectsTranscriptLiveUi {
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptLiveController: QaapTranscriptLiveController | undefined;
    /** @internal Per-conversation throttle for live-event driven GET /conversation refetches. */
    public readonly transcriptRefetchThrottle = new QaapTranscriptRefetchThrottle();
    /**
     * Avoid remounting the sticky composer on every SSE patch once a turn looks visually idle.
     * @internal Used by the extracted mobile-projects-transcript-live-ui-* modules.
     */
    public transcriptTurnVisuallySettledActive = false;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptPreviewOfferTimer: number | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptPreviewOfferAnnouncedUrl: string | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptPreviewSettlePollUntil: number | undefined;
    /**
     * @internal Retires a chat "Starting preview…" request that stalls with no URL and no progress.
     * Timers come from the window that hosts the transcript.
     */
    public readonly previewStartingWatchdog = new QaapPreviewStartingWatchdog(window, () => onTranscriptPreviewStartStalledExtracted(this));
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptDevPreviewBootstrapConversationId: string | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public bootstrapPreviewListenerInitialized = false;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public pendingSseRenderConv: QaapAgentConversationDTO | undefined;

    /**
     * @internal The thread-store document last handed to {@link pendingSseRenderConv} instead of being painted at once.
     * While both are the same object, that snapshot is newer than `transcriptLastConv` and the next live frame builds on it.
     */
    public deferredStoreDocument: QaapAgentConversationDTO | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public threadStoreSummaryDispose: Disposable = Disposable.NULL;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public sseRenderRafId = 0;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public sseRenderTimer: number | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public lastMountedApprovalId: string | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public lastInlineApprovalSyncKey: string | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptComposerActivityTimer: number | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptComposerActivityIdleHandle: TranscriptIdleWorkHandle | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptPreviewPollIntervalMs = TRANSCRIPT_PREVIEW_POLL_BASE_MS;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptPreviewPollMisses = 0;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptVisualVerificationPollTimer: number | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public transcriptVisualVerificationPollUntil: number | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public refreshInFlight: Promise<void> | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public refreshInFlightConversationId: string | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public readonly transcriptPreviewFailureReportedFor = new Set<string>();
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public visibilityResumeListenerInstalled = false;
    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public readonly agUiLiveBridge: QaapAgUiTranscriptLiveBridge;

    constructor(
        /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
        public readonly host: MobileProjectsTranscriptLiveHost,
    ) {
        this.agUiLiveBridge = new QaapAgUiTranscriptLiveBridge(() => this.host.agUiFrontendTools);
        this.ensureBootstrapPreviewListener();
        this.ensureVisibilityResumeListener();
    }

    touchTranscriptTransportEvent(): void {
        this.host.transcriptLastTransportEventAt = Date.now();
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public touchTranscriptSemanticProgressFromConversation(conv: QaapAgentConversationDTO): void {
        touchTranscriptSemanticProgressFromConversationExtracted(this, conv);
    }

    clearTranscriptSemanticProgressClock(): void {
        clearTranscriptSemanticProgressClockExtracted(this);
    }

    seedTranscriptSemanticProgressClock(): void {
        seedTranscriptSemanticProgressClockExtracted(this);
    }

    readOpenTranscriptRollbackSnapshot(conversationId: string): QaapAgentConversationDTO | undefined {
        return readOpenTranscriptRollbackSnapshotExtracted(this, conversationId);
    }

    restoreOpenTranscriptSnapshot(conv: QaapAgentConversationDTO): void {
        restoreOpenTranscriptSnapshotExtracted(this, conv);
    }

    applyOptimisticConversationCancel(summary: QaapAgentConversationSummaryDTO): void {
        applyOptimisticConversationCancelExtracted(this, summary);
    }

    /** Per-run Stop: the run's "Turn cancelled." row shows at once; the other runs of the session stay live. */
    applyOptimisticRunCancel(conversationId: string, messageId: string): void {
        applyOptimisticRunCancelExtracted(this, conversationId, messageId);
    }

    applyOptimisticStreamTimeoutRetry(summary: QaapAgentConversationSummaryDTO): void {
        applyOptimisticStreamTimeoutRetryExtracted(this, summary);
    }

    applyOptimisticFailedTaskRetry(summary: QaapAgentConversationSummaryDTO): void {
        applyOptimisticFailedTaskRetryExtracted(this, summary);
    }

    async resyncOpenTranscriptStreamAfterTimeout(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return resyncOpenTranscriptStreamAfterTimeoutExtracted(this, project, summary);
    }

    protected ensureVisibilityResumeListener(): void {
        ensureVisibilityResumeListenerExtracted(this);
    }

    conversationTranscriptFingerprint(conv: QaapAgentConversationDTO): string {
        return buildConversationTranscriptFingerprint(conv);
    }

    handleTranscriptSseMessage(event: ConversationLiveMessageEvent): void {
        handleTranscriptSseMessageExtracted(this, event);
    }

    handleTranscriptPendingQueueEvent(event: ConversationPendingQueueEvent): void {
        handleTranscriptPendingQueueEventExtracted(this, event);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public sseDeltaResyncTimer: number | undefined;

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public scheduleSseDeltaResync(): void {
        scheduleSseDeltaResyncExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public resolveLiveSseMessage(event: ConversationLiveMessageEvent): QaapAgentMessageDTO | undefined {
        return resolveLiveSseMessageExtracted(this, event);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public pauseTranscriptBackgroundRenders(): void {
        pauseTranscriptBackgroundRendersExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public schedulePendingSseRender(): void {
        schedulePendingSseRenderExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public isActiveTranscriptNearBottom(): boolean {
        return isActiveTranscriptNearBottomExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public flushPendingSseRender(): void {
        flushPendingSseRenderExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public cacheTranscriptConversation(document: QaapAgentConversationDTO): void {
        this.host.transcriptConversationCache.set(document.id, document);
        this.host.conversations?.cacheDocument(document);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public bindOpenTranscriptThreadStore(conversationId: string): void {
        bindOpenTranscriptThreadStoreExtracted(this, conversationId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public readCachedTranscriptConversation(conversationId: string): QaapAgentConversationDTO | undefined {
        return this.host.conversations?.threadStore.getDocument(conversationId)
            ?? this.host.transcriptConversationCache.get(conversationId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public applyTranscriptSseRender(next: QaapAgentConversationDTO, eventMessage: QaapAgentMessageDTO,): void {
        applyTranscriptSseRenderExtracted(this, next, eventMessage);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public scheduleTranscriptComposerActivityRefresh(conv: QaapAgentConversationDTO): void {
        scheduleTranscriptComposerActivityRefreshExtracted(this, conv);
    }

    stopTranscriptComposerActivityRefresh(): void {
        stopTranscriptComposerActivityRefreshExtracted(this);
    }

    syncTranscriptConversationSettledChrome(): void {
        syncTranscriptConversationSettledChromeExtracted(this);
    }

    ensureBootstrapPreviewListener(): void {
        ensureBootstrapPreviewListenerExtracted(this);
    }

    kickoffTranscriptDevPreviewBootstrap(conv: QaapAgentConversationDTO | undefined = this.host.transcriptLastConv): void {
        kickoffTranscriptDevPreviewBootstrapExtracted(this, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public async maybeReportTranscriptPreviewBootstrapFailure(conv: QaapAgentConversationDTO, bootstrap: QaapProjectBootstrapService,): Promise<void> {
        return maybeReportTranscriptPreviewBootstrapFailureExtracted(this, conv, bootstrap);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public async openReadyTranscriptPreviewUrl(readyUrl: string, _conv: QaapAgentConversationDTO | undefined = this.host.transcriptLastConv,): Promise<void> {
        return openReadyTranscriptPreviewUrlExtracted(this, readyUrl, _conv);
    }

    async finalizeTranscriptDevPreviewAfterSettle(): Promise<void> {
        return finalizeTranscriptDevPreviewAfterSettleExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public maybeActivateTranscriptDevPreview(conv: QaapAgentConversationDTO | undefined = this.host.transcriptLastConv): void {
        maybeActivateTranscriptDevPreviewExtracted(this, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public ensureTranscriptDevPreviewWatch(conv: QaapAgentConversationDTO, options?: { readonly restartPreviewPoll?: boolean },): void {
        ensureTranscriptDevPreviewWatchExtracted(this, conv, options);
    }

    onTranscriptUserMessageSubmitted(content: string, conv: QaapAgentConversationDTO): void {
        onTranscriptUserMessageSubmittedExtracted(this, content, conv);
    }

    maybeSyncTranscriptVisuallySettledChrome(conv: QaapAgentConversationDTO): void {
        maybeSyncTranscriptVisuallySettledChromeExtracted(this, conv);
    }

    isActiveTranscriptConversation(summaryId: string): boolean {
        return this.host.transcriptOpenSummaryId === summaryId
            && (this.host.transcriptSheet !== undefined || this.host.agentsHubInlineActive);
    }

    resolveActiveTranscriptChatHost(): HTMLElement | undefined {
        // The inline shell host can survive a replaceChildren() during a Work Hub
        // re-render even though it is no longer attached. Prefer the connected host,
        // otherwise a stale inline reference hides the live transcript host behind it.
        const inlineHost = this.host.agentsHubInlineChatHost;
        if (inlineHost?.isConnected) {
            return inlineHost;
        }
        const sheetHost = this.host.transcriptChatHost;
        return sheetHost?.isConnected ? sheetHost : undefined;
    }

    resolveTranscriptRefreshContext(): {
        project: MobileProjectEntry;
        summary: QaapAgentConversationSummaryDTO;
        chatHost: HTMLElement;
    } | undefined {
        return resolveTranscriptRefreshContextExtracted(this);
    }

    stopTranscriptLiveWatch(): void {
        stopTranscriptLiveWatchExtracted(this);
    }

    stopTranscriptApprovalRefresh(): void {
        stopTranscriptApprovalRefreshExtracted(this);
    }

    scheduleTranscriptApprovalRefresh(): void {
        scheduleTranscriptApprovalRefreshExtracted(this);
    }

    async refreshTranscriptApprovals(): Promise<void> {
        return refreshTranscriptApprovalsExtracted(this);
    }

    ensureTranscriptLiveController(): QaapTranscriptLiveController {
        return ensureTranscriptLiveControllerExtracted(this);
    }

    renderTranscriptInlineApproval(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        removeTranscriptPendingApprovalHosts(host);
        this.syncTranscriptPendingApproval(conv);
    }

    /** Whether the backend reports a real, answerable approval for this tool call. */
    hasPendingTranscriptToolApproval(conversationId: string, toolUseId: string): boolean {
        return !!findTranscriptToolApproval(this.host.cachedAgentApprovals, conversationId, toolUseId);
    }

    getPendingTranscriptToolApproval(conversationId: string, toolUseId: string,): QaapAgentApprovalRequestDTO | undefined {
        return getPendingTranscriptToolApprovalExtracted(this, conversationId, toolUseId);
    }

    syncTranscriptPendingApproval(conv: QaapAgentConversationDTO): void {
        syncTranscriptPendingApprovalExtracted(this, conv);
    }

    optimisticallyDismissTranscriptApproval(approval: QaapAgentApprovalRequestDTO): void {
        optimisticallyDismissTranscriptApprovalExtracted(this, approval);
    }

    restoreOptimisticallyDismissedTranscriptApproval(approval: QaapAgentApprovalRequestDTO): void {
        restoreOptimisticallyDismissedTranscriptApprovalExtracted(this, approval);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public buildTranscriptApprovalSyncKey(chatHost: HTMLElement | undefined, conv: QaapAgentConversationDTO, pendingId: string | undefined,): string {
        return buildTranscriptApprovalSyncKeyExtracted(this, chatHost, conv, pendingId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public reconcileTranscriptInlineToolApprovalCards(chatHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        reconcileTranscriptInlineToolApprovalCardsExtracted(this, chatHost, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public findTranscriptToolSegment(conv: QaapAgentConversationDTO, toolUseId: string,): Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }> | undefined {
        return findTranscriptToolSegmentExtracted(this, conv, toolUseId);
    }

    stopTranscriptPreviewOfferRefresh(): void {
        stopTranscriptPreviewOfferRefreshExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public resolveTranscriptPreviewPollIntervalMs(): number {
        return resolveTranscriptPreviewPollIntervalMsExtracted(this);
    }

    scheduleTranscriptPreviewOfferRefresh(conv: QaapAgentConversationDTO | undefined = this.host.transcriptLastConv, options?: { readonly restart?: boolean },): void {
        scheduleTranscriptPreviewOfferRefreshExtracted(this, conv, options);
    }

    async refreshTranscriptPreviewOffer(conv: QaapAgentConversationDTO | undefined = this.host.transcriptLastConv): Promise<void> {
        return refreshTranscriptPreviewOfferExtracted(this, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public async resolveReadyTranscriptPreviewUrl(conv: QaapAgentConversationDTO): Promise<string | undefined> {
        return resolveReadyTranscriptPreviewUrlExtracted(this, conv);
    }

    ensureTranscriptConversationRefresh(): void {
        ensureTranscriptConversationRefreshExtracted(this);
    }

    /**
     * Live channel (WebSocket / SSE) reconnected: keep the active-task poll armed, and only
     * force a full `GET /:id` rehydration when protocol v2 cannot resume the open thread
     * incrementally via `hello` / `focus(sinceSeq)` (e.g. v1 transport, SSE fallback, or no cursor).
     */
    handleTranscriptTransportReconnected(): void {
        const conversationId = this.host.transcriptOpenSummaryId;
        if (!conversationId) {
            return;
        }
        this.ensureTranscriptConversationRefresh();
        this.ensureTranscriptLiveController().ensureActivePoll();
        if (this.host.conversations?.canResumeThreadIncrementally?.(conversationId)) {
            return;
        }
        void this.refreshOpenTranscriptConversation({ forcePoll: true });
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public scheduleTranscriptVisualVerificationPoll(conversationId: string): void {
        scheduleTranscriptVisualVerificationPollExtracted(this, conversationId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public stopTranscriptVisualVerificationPoll(): void {
        stopTranscriptVisualVerificationPollExtracted(this);
    }

    scheduleTranscriptConversationRefresh(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, _chatHost: HTMLElement,): void {
        scheduleTranscriptConversationRefreshExtracted(this, project, summary, _chatHost);
    }

    renderOpenTranscriptPlaceholder(chatHost: HTMLElement, summary: QaapAgentConversationSummaryDTO,): void {
        renderOpenTranscriptPlaceholderExtracted(this, chatHost, summary);
    }

    applyCachedTranscriptOnOpen(summary: QaapAgentConversationSummaryDTO, chatHost: HTMLElement,): boolean {
        return applyCachedTranscriptOnOpenExtracted(this, summary, chatHost);
    }

    isTrustedOpenTranscriptCache(cached: QaapAgentConversationDTO, summary: QaapAgentConversationSummaryDTO): boolean {
        return isTrustedOpenTranscriptCache(cached, summary);
    }

    peekCachedOpenTranscript(conversationId: string): QaapAgentConversationDTO | undefined {
        return this.readCachedTranscriptConversation(conversationId);
    }

    reconcileConversationListSummary(full: QaapAgentConversationDTO): QaapAgentConversationSummaryDTO {
        return reconcileConversationListSummaryExtracted(this, full);
    }

    async resolveOpenTranscriptConversation(summary: QaapAgentConversationSummaryDTO,): Promise<QaapAgentConversationDTO | undefined> {
        return resolveOpenTranscriptConversationExtracted(this, summary);
    }

    /** Re-reads the open conversation from the server (after a Stop expired or failed). */
    refreshOpenTranscriptAfterStop(): void {
        void this.refreshOpenTranscriptConversation({ forcePoll: true, bypassCache: true });
    }

    async refreshOpenTranscriptConversation(options?: QaapTranscriptLiveRefreshOptions,): Promise<void> {
        return refreshOpenTranscriptConversationExtracted(this, options);
    }

    /** @internal Used by the extracted mobile-projects-transcript-live-ui-* modules. */
    public async doRefreshOpenTranscriptConversation(options?: QaapTranscriptLiveRefreshOptions,): Promise<void> {
        return doRefreshOpenTranscriptConversationExtracted(this, options);
    }

    isWatchingOpenTranscript(conversationId: string): boolean {
        return this.host.transcriptOpenSummaryId === conversationId
            && this.isActiveTranscriptConversation(conversationId);
    }
}
