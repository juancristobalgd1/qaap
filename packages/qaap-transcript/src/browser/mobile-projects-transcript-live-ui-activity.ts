import type { MobileProjectsTranscriptLiveUiContext } from './mobile-projects-transcript-live-ui-context';
// Extracted from mobile-projects-transcript-live-ui.ts

import {
    QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
    conversationToSummary,
    getConversation,
    mergeConversationTailWithLoadedOlder,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { keepComputerQueueOnly } from '@theia/qaap-shared-core/lib/common/qaap-pending-user-messages-merge';
import { conversationUsesInteractiveApprovals } from '@theia/qaap-shared-core/lib/common/qaap-agent-interactive-approvals';
import {
    shouldSkipStreamingTranscriptRefetch,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-sse-delta';
import {
    conversationShouldWatchDevPreview,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import {
    shouldForceTranscriptRenderOnStatusSettle,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { warmAgentTurnPath } from '@theia/qaap-shared-core/lib/common/qaap-agent-turn-warm';
import { resolveTranscriptEffectiveStatus } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import {
    type QaapTranscriptLiveRefreshOptions,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-live-controller';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { qaapStopAck } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import { overlayPendingStopOnConversation } from '../common/qaap-transcript-stop-overlay';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { noteTranscriptSecretCardDocumentExtracted } from './mobile-projects-transcript-live-ui-timeline';

export function scheduleTranscriptConversationRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        _chatHost: HTMLElement,): void {
        ctx.transcriptTurnVisuallySettledActive = false;
        warmAgentTurnPath(
            ctx.host.projectsService.getProjectCwd(project) ?? summary.cwd,
            { warmLiveTransport: () => ctx.host.conversations?.warmLiveTransport() },
        );
        const controller = ctx.ensureTranscriptLiveController();
        controller.watch(summary.id);
        ctx.bindOpenTranscriptThreadStore(summary.id);
        ctx.host.transcriptScheduleRefresh = controller.onScheduleRefresh;
        ctx.scheduleTranscriptApprovalRefresh();
        // Always force a GET on open/switch so incomplete SSE caches / preview shells
        // cannot stick until the next SSE event (transcript looked truncated on reopen).
        void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
}

export function renderOpenTranscriptPlaceholderExtracted(ctx: MobileProjectsTranscriptLiveUiContext, chatHost: HTMLElement,
        summary: QaapAgentConversationSummaryDTO,): void {
        // Never paint lastMessagePreview as a fake transcript row — it is list chrome (often
        // mid-sentence / truncated) and sticks until a GET finishes. Show an empty shell instead.
        ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, {
            id: summary.id,
            cwd: summary.cwd,
            agentId: summary.agentId,
            title: summary.title,
            status: summary.status,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            messages: [],
        });
}

/**
 * Only reuse a cached document when it looks complete vs the list summary.
 * Incomplete SSE caches and stale messageCount mismatches caused truncated
 * transcripts on reopen ("uld you like to work on?").
 */
export function isTrustedOpenTranscriptCache(
    cached: QaapAgentConversationDTO,
    summary: QaapAgentConversationSummaryDTO,
): boolean {
    if (cached.id !== summary.id) {
        return false;
    }
    if (cached.messages.some(message => message.id.endsWith(':summary-preview'))) {
        return false;
    }
    const expected = summary.messageCount;
    const loadedTotal = cached.totalMessageCount ?? cached.messages.length;
    if (typeof expected === 'number' && expected > 0 && loadedTotal < expected) {
        return false;
    }
    if (cached.messages.length === 0 && resolveTranscriptEffectiveStatus(cached) !== 'streaming') {
        return false;
    }
    return true;
}

export function applyCachedTranscriptOnOpenExtracted(ctx: MobileProjectsTranscriptLiveUiContext, summary: QaapAgentConversationSummaryDTO,
        chatHost: HTMLElement,): boolean {
        const cached = ctx.readCachedTranscriptConversation(summary.id);
        if (!cached || !isTrustedOpenTranscriptCache(cached, summary)) {
            return false;
        }
        // Safety net: merge the fresh summary status into the cached document so
        // the transcript never shows a stale streaming/idle indicator on reopen.
        const synced = cached.status !== summary.status || cached.updatedAt < summary.updatedAt
            ? { ...cached, status: summary.status, updatedAt: Math.max(cached.updatedAt, summary.updatedAt) }
            : cached;
        ctx.host.transcriptLastConv = synced;
        ctx.host.transcriptLastFingerprint = ctx.conversationTranscriptFingerprint(synced);
        ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, synced);
        ctx.host.conversations?.cacheDocument(synced);
        return true;
}

export function reconcileConversationListSummaryExtracted(ctx: MobileProjectsTranscriptLiveUiContext, full: QaapAgentConversationDTO): QaapAgentConversationSummaryDTO {
        const snapshot = conversationToSummary(full);
        const stored = ctx.host.conversations?.findSummaryById(full.id);
        const shouldPersist = !stored
            || stored.status !== snapshot.status
            || snapshot.updatedAt > stored.updatedAt
            || stored.activityLabel !== snapshot.activityLabel;
        if (shouldPersist) {
            ctx.host.conversations?.recordSnapshot(snapshot);
        }
        return snapshot;
}

export async function resolveOpenTranscriptConversationExtracted(ctx: MobileProjectsTranscriptLiveUiContext, summary: QaapAgentConversationSummaryDTO,): Promise<QaapAgentConversationDTO | undefined> {
        if (summary.source === 'theia-chat' || summary.id.startsWith('theia-chat-service:')) {
            return ctx.host.getChatServiceConversation(summary);
        }
        try {
            return await getConversation(summary.id, {
                limit: QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
                compact: true,
                trimText: true,
            });
        } catch {
            if (summary.sessionId) {
                return ctx.host.getChatServiceConversation(summary);
            }
            return undefined;
        }
}

export async function refreshOpenTranscriptConversationExtracted(ctx: MobileProjectsTranscriptLiveUiContext, options?: QaapTranscriptLiveRefreshOptions,): Promise<void> {
        const activeId = ctx.host.transcriptOpenSummaryId;
        if (ctx.refreshInFlight && ctx.refreshInFlightConversationId === activeId) {
            if (options?.forceStatusSettle) {
                return ctx.refreshInFlight.then(() => ctx.refreshOpenTranscriptConversation(options));
            }
            return ctx.refreshInFlight;
        }
        ctx.refreshInFlightConversationId = activeId;
        ctx.refreshInFlight = ctx.doRefreshOpenTranscriptConversation(options).finally(() => {
            ctx.refreshInFlight = undefined;
            ctx.refreshInFlightConversationId = undefined;
        });
        return ctx.refreshInFlight;
}

export async function doRefreshOpenTranscriptConversationExtracted(ctx: MobileProjectsTranscriptLiveUiContext, options?: QaapTranscriptLiveRefreshOptions,): Promise<void> {
        const context = ctx.resolveTranscriptRefreshContext();
        if (!context) {
            return;
        }
        const { project: activeProject, summary: activeSummary, chatHost: activeChatHost } = context;
        if (ctx.host.transcriptHeaderUi.isPendingNewChatSummary(activeSummary)) {
            return;
        }
        if (!ctx.isActiveTranscriptConversation(activeSummary.id)) {
            return;
        }
        if (shouldSkipStreamingTranscriptRefetch(ctx.host.transcriptLastConv, ctx.host.transcriptLastSseDeltaAt)
            && !options?.forceStatusSettle
            && !options?.forcePoll) {
            return;
        }
        const cached = options?.forcePoll && !options.bypassCache
            ? ctx.readCachedTranscriptConversation(activeSummary.id)
            : undefined;
        const cachedSnapshot = cached && keepComputerQueueOnly(cached, ctx.host.conversations?.findSummaryById?.(cached.id)?.handoff?.live);
        const localSnapshot = cachedSnapshot && qaapStopAck.isStopOverlayActive(activeSummary.id)
            ? overlayPendingStopOnConversation(cachedSnapshot)
            : cachedSnapshot;
        if (localSnapshot && localSnapshot.messages.length > 0) {
            const cacheFingerprint = ctx.conversationTranscriptFingerprint(localSnapshot);
            if (ctx.host.transcriptLastFingerprint !== cacheFingerprint) {
                ctx.host.transcriptLastFingerprint = cacheFingerprint;
                ctx.host.transcriptMessagesUi.renderTranscriptMessages(activeChatHost, localSnapshot);
            }
            ctx.host.transcriptLastConv = localSnapshot;
        }
        // A GET that started before a Stop settled may predate the acknowledgement: its streaming
        // answer must not repaint the stopped run as working.
        const stopSequenceAtStart = qaapStopAck.currentSequence();
        try {
            const answered = await ctx.resolveOpenTranscriptConversation(activeSummary);
            if (!answered) {
                // The thread is gone (merged or closed from its worktree, deleted in another tab): the server's
                // change frame can trigger this refetch before the action's own response lands. A warning here
                // would replace the action's success toast with "Conversation not found", so stay quiet.
                console.warn('[qaap] transcript refresh: conversation not found', activeSummary.id);
                return;
            }
            if (!ctx.isActiveTranscriptConversation(activeSummary.id) || !activeChatHost.isConnected) {
                return;
            }
            if (answered.status === 'streaming' && qaapStopAck.settledSince(answered.id, stopSequenceAtStart)) {
                return;
            }
            if (answered.status !== 'streaming') {
                // The server reports the run ended: a Stop still pending cannot end a turn that is over.
                qaapStopAck.reportServerIdle(answered.id);
            }
            const mergedAnswered = keepComputerQueueOnly(
                mergeConversationTailWithLoadedOlder(ctx.host.transcriptLastConv, answered),
                ctx.host.conversations?.findSummaryById?.(answered.id)?.handoff?.live,
            );
            const full = qaapStopAck.isStopOverlayActive(mergedAnswered.id)
                ? overlayPendingStopOnConversation(mergedAnswered)
                : mergedAnswered;
            const previousConv = ctx.host.transcriptLastConv;
            const fingerprint = ctx.conversationTranscriptFingerprint(full);
            const fingerprintUnchanged = fingerprint === ctx.host.transcriptLastFingerprint;
            const forceStatusSettle = options?.forceStatusSettle
                || shouldForceTranscriptRenderOnStatusSettle(
                    previousConv,
                    full,
                    fingerprintUnchanged,
                );
            if (fingerprintUnchanged && !forceStatusSettle) {
                ctx.host.transcriptLastConv = full;
                ctx.cacheTranscriptConversation(full);
                const reconciledSummary = ctx.reconcileConversationListSummary(full);
                ctx.host.transcriptOpenSummary = reconciledSummary;
                if (ctx.host.transcriptComposerSummary?.id === full.id) {
                    ctx.host.transcriptComposerSummary = reconciledSummary;
                }
                if (ctx.host.transcriptComposerSummary?.id === full.id
                    && ctx.host.transcriptComposerPrefsConvId !== full.id) {
                    ctx.host.transcriptStickyComposerUi.applyTranscriptComposerPrefsFromConversation(full, activeProject, activeSummary);
                    ctx.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                }
                // A move to (or back from) Qaaq cloud changes only the lease, which the transcript fingerprint does not
                // hash: without this the banner and the composer lock kept the pre-move state until the next message.
                if (ctx.host.transcriptComposerSummary?.id === full.id) {
                    ctx.host.transcriptStickyComposerUi.syncTranscriptCloudHandoff?.();
                }
                if (conversationUsesInteractiveApprovals(full)) {
                    ctx.syncTranscriptPendingApproval(full);
                }
                if (reconciledSummary.status !== 'streaming' && ctx.host.transcriptLastStatus === 'streaming') {
                    ctx.syncTranscriptConversationSettledChrome();
                }
                if (full.status !== 'streaming' && !ctx.host.transcriptPreviewRequestPending) {
                    ctx.host.transcriptLastSseDeltaAt = undefined;
                    ctx.clearTranscriptSemanticProgressClock();
                }
                return;
            }
            if (full.status === 'streaming') {
                ctx.touchTranscriptSemanticProgressFromConversation(full);
            }
            // Paint BEFORE publishing `transcriptLastConv` and caching: the streaming patcher diffs
            // `full` against `transcriptLastConv`, so publishing first makes prev === next and turns
            // streaming refreshes (including queue changes) into skipped no-ops.
            ctx.host.transcriptMessagesUi.renderTranscriptMessages(activeChatHost, full);
            ctx.host.transcriptLastConv = full;
            // Stamp fingerprint BEFORE caching so the synchronous threadStore subscriber does
            // not trigger a duplicate full render after the paint above.
            ctx.host.transcriptLastFingerprint = fingerprint;
            ctx.cacheTranscriptConversation(full);
            const reconciledSummary = ctx.reconcileConversationListSummary(full);
            ctx.host.transcriptOpenSummary = reconciledSummary;
            if (ctx.host.transcriptComposerSummary?.id === full.id) {
                ctx.host.transcriptComposerSummary = reconciledSummary;
            }
            let composerRemounted = false;
            if (ctx.host.transcriptComposerSummary?.id === full.id
                && ctx.host.transcriptComposerPrefsConvId !== full.id) {
                ctx.host.transcriptStickyComposerUi.applyTranscriptComposerPrefsFromConversation(full, activeProject, activeSummary);
                ctx.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                composerRemounted = true;
            }
            // Never block first message paint on preview port-probing / project fetches.
            void ctx.host.syncTranscriptPreviewFromConversation(activeProject, activeSummary, full);
            if (conversationUsesInteractiveApprovals(full)) {
                ctx.syncTranscriptPendingApproval(full);
            }
            if (ctx.host.transcriptComposerSummary?.id === full.id) {
                ctx.host.transcriptStickyComposerUi.refreshTranscriptComposerActivityIfNeeded(full);
            }
            if (ctx.host.transcriptSheet) {
                const surfaceTab = ctx.host.executionSurfaceTabsUi.executionSurfaceTabForProject(activeProject);
                ctx.host.executionSurfaceTabsUi.showOnlyExecutionSurfaceTab(surfaceTab);
                ctx.host.executionSurfaceTabsUi.mountTranscriptSurfaceTab(activeProject, activeSummary, surfaceTab);
                ctx.host.executionSurfaceTabsUi.syncExecutionSurfaceChrome(activeProject);
            }
            ctx.host.handleTranscriptStatusForAutoVerify(activeProject, activeSummary, full.status);
            const previousStatus = ctx.host.transcriptLastStatus;
            if (full.status !== 'streaming') {
                ctx.host.transcriptLastSseDeltaAt = undefined;
                ctx.clearTranscriptSemanticProgressClock();
                ctx.syncTranscriptConversationSettledChrome();
            } else {
                ctx.host.transcriptLastStatus = full.status;
                if (previousStatus !== 'streaming') {
                    // Turn resumed from idle (drained queue batch, PR wake, goal loop, another tab):
                    // flip the composer to Stop + streaming glow and refresh header/sidebar chrome.
                    if (!composerRemounted) {
                        ctx.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                    }
                    ctx.host.transcriptComposerSendRefresh?.();
                    ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
                }
            }
            noteTranscriptSecretCardDocumentExtracted(ctx, full);
            if (full.status === 'streaming') {
                ctx.scheduleTranscriptApprovalRefresh();
                ctx.maybeActivateTranscriptDevPreview(full);
            } else if (conversationShouldWatchDevPreview(full, window.location.origin)) {
                void ctx.finalizeTranscriptDevPreviewAfterSettle();
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn('[qaap] transcript refresh failed:', message);
            MobileSnackbar.show(message, { kind: 'warning', duration: 3200 });
        }
}

