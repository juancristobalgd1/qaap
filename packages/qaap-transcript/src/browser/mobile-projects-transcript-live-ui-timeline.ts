import type { MobileProjectsTranscriptLiveUiContext } from './mobile-projects-transcript-live-ui-context';
// Extracted from mobile-projects-transcript-live-ui.ts

import { nextTranscriptPreviewPollMisses } from '../common/qaap-transcript-preview-poll-backoff';
import { qaapStopAck } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import { Event as TheiaEvent } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import {
    type QaapAgentConversationDTO,
    type QaapAgentMessageSegmentDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { conversationUsesInteractiveApprovals } from '@theia/qaap-shared-core/lib/common/qaap-agent-interactive-approvals';
import {
    answerAgentQuestion,
    fetchAgentApprovals,
    markAgentApprovalOptimisticallyResolved,
    unmarkAgentApprovalOptimisticallyResolved,
    type QaapAgentApprovalRequestDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import {
    conversationAwaitsQuestionCard,
    conversationAwaitsSecretCard,
    findTranscriptToolApproval,
    isPendingTranscriptToolSegment,
    resolveTranscriptApprovalQueryCwd,
    resolveTranscriptInlineApproval,
} from '../common/qaap-transcript-approval-inline';
import { TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';
import {
    clearTranscriptPendingApprovalBar,
    isTranscriptPendingApprovalBarMounted,
    mountTranscriptPendingApprovalBar,
    removeTranscriptPendingApprovalHosts,
    scrollTranscriptPendingApprovalIntoView,
} from './qaap-transcript-inline-approval-ui';
import { respondToTranscriptApproval } from './qaap-transcript-approval-respond';
import {
    conversationShouldWatchDevPreview,
    resolveReadyTranscriptPreviewUrlFromProbe,
    transcriptPreviewProbeBackoffMs,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { isQaapAgentDrivenPreviewCached } from '@theia/qaap-shared-core/lib/browser/qaap-agent-preview-client';
import { probeQaapDevPreviewPort } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import { findLatestReadyPreviewToolUrl } from './mobile-preview-tool-card';
import {
    TRANSCRIPT_TOOL_USE_ID_ATTR,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { isTranscriptDocumentVisible } from '../common/qaap-transcript-document-visibility';
import {
    recordTranscriptRenderMetric,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import {
    QaapTranscriptLiveController,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-live-controller';
import { TRANSCRIPT_VISUAL_VERIFICATION_POLL_BUDGET_MS } from './mobile-projects-transcript-live-ui';
import { TRANSCRIPT_VISUAL_VERIFICATION_POLL_MS } from './mobile-projects-transcript-live-ui';
import { TRANSCRIPT_PREVIEW_POLL_BASE_MS } from './mobile-projects-transcript-live-ui';
import { TRANSCRIPT_PREVIEW_POLL_MAX_MS, TRANSCRIPT_SSE_COALESCE_RAF } from './mobile-projects-transcript-live-ui';
import {
    type ApprovalPollState,
    INITIAL_APPROVAL_POLL_STATE,
    approvalListKey,
    nextApprovalPollDelayMs,
    recordApprovalPollOutcome,
} from '@theia/qaap-shared-core/lib/common/qaap-approval-poll-backoff';

export function stopTranscriptLiveWatchExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        ctx.transcriptTurnVisuallySettledActive = false;
        if (ctx.sseDeltaResyncTimer !== undefined) {
            window.clearTimeout(ctx.sseDeltaResyncTimer);
            ctx.sseDeltaResyncTimer = undefined;
        }
        if (ctx.sseRenderRafId) {
            cancelAnimationFrame(ctx.sseRenderRafId);
            ctx.sseRenderRafId = 0;
        }
        if (ctx.sseRenderTimer !== undefined) {
            window.clearTimeout(ctx.sseRenderTimer);
            ctx.sseRenderTimer = undefined;
        }
        ctx.pendingSseRenderConv = undefined;
        ctx.lastMountedApprovalId = undefined;
        ctx.lastInlineApprovalSyncKey = undefined;
        ctx.transcriptPreviewPollIntervalMs = TRANSCRIPT_PREVIEW_POLL_BASE_MS;
        ctx.transcriptPreviewPollMisses = 0;
        ctx.stopTranscriptVisualVerificationPoll();
        ctx.stopTranscriptComposerActivityRefresh();
        ctx.transcriptLiveController?.stopWatch();
        ctx.host.transcriptScheduleRefresh = undefined;
        ctx.stopTranscriptApprovalRefresh();
        ctx.stopTranscriptPreviewOfferRefresh();
}

export function stopTranscriptApprovalRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.host.transcriptApprovalRefreshTimer !== undefined) {
            window.clearTimeout(ctx.host.transcriptApprovalRefreshTimer);
            ctx.host.transcriptApprovalRefreshTimer = undefined;
        }
}

/**
 * Whether the latest rendered document of each host's open transcript waits on an unfinished `request_secret` call.
 * Set by {@link noteTranscriptSecretCardDocumentExtracted} from the documents the live render paths receive, because
 * `transcriptLastConv` can lag behind them (summary deltas carry no segments).
 */
const secretCardAwaitedByHost = new WeakMap<object, boolean>();

/** Longest gap between approval polls while a `request_secret` card may be waiting (the agent is blocked on it). */
const SECRET_CARD_POLL_MAX_MS = 1500;

/**
 * Whether the open transcript polls its pending approvals: interactive-approval runs, and any run parked on a
 * `request_secret` or `ask_user_question` card (which autonomous / full-access runs show too).
 */
function transcriptNeedsApprovalPoll(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): boolean {
    return conversationUsesInteractiveApprovals(conv) || conversationAwaitsSecretCard(conv) || conversationAwaitsQuestionCard(conv)
        || transcriptSecretCardWaiting(ctx, conv) || transcriptThreadsMayAsk(ctx, conv);
}

/** Whether a thread this chat opened may ask the user something: one works, or its card is on screen and has to go when it is answered elsewhere. */
export function transcriptThreadsMayAsk(ctx: Pick<MobileProjectsTranscriptLiveUiContext, 'host'>, conv: QaapAgentConversationDTO): boolean {
    return ctx.host.cachedAgentApprovals.some(approval => approval.fromThread && approval.parentConversationId === conv.id)
        || !!ctx.host.conversations?.listAllSummaries?.().some(summary => summary.openedFromId === conv.id && summary.status === 'streaming');
}

/**
 * Whether a `request_secret` card may be waiting for the user in this transcript: the rendered document waits on one, or
 * the summary says so (a helper of this conversation asked; the parent may be idle while the helper runs).
 */
function transcriptSecretCardWaiting(ctx: MobileProjectsTranscriptLiveUiContext, conv?: QaapAgentConversationDTO): boolean {
    return secretCardAwaitedByHost.get(ctx.host) === true || conv?.secretRequestPending === true;
}

/**
 * Records whether a freshly rendered document waits on a `request_secret` or `ask_user_question` card. When waiting
 * starts (a card just parked, including in full-access mode) or stops (answered, dismissed, expired, or turn ended),
 * the approval list is refreshed at once so the card appears immediately and never goes stale.
 */
export function noteTranscriptSecretCardDocumentExtracted(ctx: MobileProjectsTranscriptLiveUiContext, document: QaapAgentConversationDTO): void {
    const awaited = conversationAwaitsSecretCard(document) || conversationAwaitsQuestionCard(document);
    const was = secretCardAwaitedByHost.get(ctx.host) === true;
    secretCardAwaitedByHost.set(ctx.host, awaited);
    if (was !== awaited) {
        void ctx.refreshTranscriptApprovals();
        if (awaited) {
            ctx.scheduleTranscriptApprovalRefresh();
        }
    }
}

/** Per-host poll backoff state. Keyed by the host so the poller keeps its state across re-arms. */
const approvalPollStateByHost = new WeakMap<object, ApprovalPollState>();

/**
 * Arms the single approval poll. An already-armed timer is kept, not restarted: SSE ticks and
 * render passes call this constantly, and restarting on each one used to fire a request per tick
 * (the old fixed 320 ms cadence). The delay grows while the pending list is unchanged, backs off
 * on errors, and a hidden tab only re-checks visibility locally without any request.
 */
export function scheduleTranscriptApprovalRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.host.transcriptApprovalRefreshTimer !== undefined) {
            return;
        }
        if (!ctx.host.transcriptOpenSummaryId || !ctx.host.transcriptLastConv
            || !transcriptNeedsApprovalPoll(ctx, ctx.host.transcriptLastConv)) {
            return;
        }
        const state = approvalPollStateByHost.get(ctx.host) ?? INITIAL_APPROVAL_POLL_STATE;
        const visible = isTranscriptDocumentVisible();
        const backoffMs = nextApprovalPollDelayMs(state, visible);
        // The agent is blocked until the user answers a secret card: keep the cadence short instead of backing off.
        // Not while polls fail: a backend that is down gets the normal backoff, not a request every 1.5 s.
        const capSecretPoll = visible && transcriptSecretCardWaiting(ctx, ctx.host.transcriptLastConv) && state.failures === 0;
        const delayMs = capSecretPoll ? Math.min(backoffMs, SECRET_CARD_POLL_MAX_MS) : backoffMs;
        ctx.host.transcriptApprovalRefreshTimer = window.setTimeout(() => {
            ctx.host.transcriptApprovalRefreshTimer = undefined;
            void ctx.refreshTranscriptApprovals();
        }, delayMs);
}

/**
 * The summary's `secretRequestPending` flag keeps the approval poll fast. After a poll, a flag with no live secret card
 * behind it (no `kind: 'secret'` card of the open conversation, its own or a helper's whose parent it is, that has not
 * expired) is stale: clear it on a copy of the open conversation so the fast poll stops. Nothing is sent to the server.
 */
export function clearStaleSecretPendingFlag(ctx: Pick<MobileProjectsTranscriptLiveUiContext, 'host'>, approvals: readonly QaapAgentApprovalRequestDTO[]): void {
        const conv = ctx.host.transcriptLastConv;
        if (!conv || conv.secretRequestPending !== true) {
            return;
        }
        const now = Date.now();
        const awaited = approvals.some(item => item.kind === 'secret'
            && (item.conversationId === conv.id || item.parentConversationId === conv.id)
            && (item.secret?.expiresAt ?? Number.POSITIVE_INFINITY) > now);
        if (!awaited) {
            ctx.host.transcriptLastConv = { ...conv, secretRequestPending: undefined };
        }
}

export async function refreshTranscriptApprovalsExtracted(ctx: MobileProjectsTranscriptLiveUiContext): Promise<void> {
        if (!ctx.host.transcriptOpenSummaryId) {
            return;
        }
        if (!isTranscriptDocumentVisible()) {
            // Hidden: no request. Re-check later (local timer only); the visibility change resumes it.
            ctx.scheduleTranscriptApprovalRefresh();
            return;
        }
        const previousKey = approvalListKey(ctx.host.cachedAgentApprovals);
        let outcome: 'changed' | 'unchanged' | 'error' = 'error';
        try {
            // Worktree tasks run outside the project root: filter by the open conversation's cwd, not the project's.
            const approvals = await fetchAgentApprovals(resolveTranscriptApprovalQueryCwd(
                ctx.host.transcriptLastConv?.cwd,
                ctx.host.transcriptOpenSummary?.cwd,
                ctx.host.transcriptOpenProject ? ctx.host.projectsService.getProjectCwd(ctx.host.transcriptOpenProject) : undefined,
            ));
            ctx.host.cachedAgentApprovals = approvals;
            clearStaleSecretPendingFlag(ctx, approvals);
            outcome = approvalListKey(approvals) === previousKey ? 'unchanged' : 'changed';
            if (ctx.host.transcriptLastConv) {
                ctx.syncTranscriptPendingApproval(ctx.host.transcriptLastConv);
            }
        } catch {
            /* best-effort */
        } finally {
            const hostState = approvalPollStateByHost.get(ctx.host) ?? INITIAL_APPROVAL_POLL_STATE;
            approvalPollStateByHost.set(ctx.host, recordApprovalPollOutcome(hostState, outcome));
            // A parked helper, or a thread that works, keeps the poll going even when this (parent) conversation is idle.
            if (ctx.host.transcriptLastConv
                && (ctx.host.transcriptLastConv.status === 'streaming' || ctx.host.transcriptLastConv.secretRequestPending === true
                    || transcriptThreadsMayAsk(ctx, ctx.host.transcriptLastConv))
                && transcriptNeedsApprovalPoll(ctx, ctx.host.transcriptLastConv)) {
                ctx.scheduleTranscriptApprovalRefresh();
            }
        }
}

export function ensureTranscriptLiveControllerExtracted(ctx: MobileProjectsTranscriptLiveUiContext): QaapTranscriptLiveController {
        if (!ctx.transcriptLiveController) {
            ctx.transcriptLiveController = new QaapTranscriptLiveController({
                isDocumentVisible: () => isTranscriptDocumentVisible(),
                isWatching: id => ctx.isWatchingOpenTranscript(id),
                getOpenSummary: () => ctx.host.transcriptOpenSummary,
                setOpenSummary: summary => { ctx.host.transcriptOpenSummary = summary; },
                getLastConv: () => ctx.host.transcriptLastConv,
                setLastConv: conv => { ctx.host.transcriptLastConv = conv; },
                getLastSseDeltaAt: () => ctx.host.transcriptLastSseDeltaAt,
                setLastSseDeltaAt: at => {
                    ctx.host.transcriptLastSseDeltaAt = at;
                },
                findSummaryById: id => ctx.host.conversations?.findSummaryById(id),
                isStopPending: id => qaapStopAck.isStopOverlayActive(id),
                refreshConversation: options => ctx.refreshOpenTranscriptConversation(options),
                renderConversation: conv => {
                    if (conv.status === 'streaming' && TRANSCRIPT_SSE_COALESCE_RAF) {
                        // Boundary summary renders arrive synchronously on the raw SSE
                        // stack — merge them into the same coalescer as token deltas so
                        // a message boundary paints once per frame instead of racing the
                        // coalesced flush. A pending delta-built snapshot is newer than
                        // this summary-merged one (its status still flows in through
                        // transcriptOpenSummary at flush time), so never overwrite it.
                        if (!ctx.pendingSseRenderConv) {
                            ctx.pendingSseRenderConv = conv;
                        }
                        ctx.schedulePendingSseRender();
                        return;
                    }
                    const chatHost = ctx.resolveActiveTranscriptChatHost();
                    if (chatHost) {
                        ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, conv);
                    }
                },
                onApprovalRefresh: () => ctx.scheduleTranscriptApprovalRefresh(),
                onConversationsChange: () => ctx.scheduleTranscriptApprovalRefresh(),
                onStatusSettled: () => ctx.syncTranscriptConversationSettledChrome(),
                conversationsOnDidChange: ctx.host.conversations?.onDidChange ?? TheiaEvent.None,
            });
        }
        return ctx.transcriptLiveController;
}

export function getPendingTranscriptToolApprovalExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string,
        toolUseId: string,): QaapAgentApprovalRequestDTO | undefined {
        return findTranscriptToolApproval(ctx.host.cachedAgentApprovals, conversationId, toolUseId);
}

export function optimisticallyDismissTranscriptApprovalExtracted(
    ctx: MobileProjectsTranscriptLiveUiContext,
    approval: QaapAgentApprovalRequestDTO,
): void {
    markAgentApprovalOptimisticallyResolved(approval.id);
    ctx.host.cachedAgentApprovals = ctx.host.cachedAgentApprovals.filter(item => item.id !== approval.id);
    if (ctx.lastMountedApprovalId === approval.id) {
        clearTranscriptPendingApprovalBar(ctx.host.transcriptComposerHost);
        ctx.lastMountedApprovalId = undefined;
    }
    ctx.lastInlineApprovalSyncKey = undefined;
    const latestConv = ctx.host.transcriptLastConv;
    if (latestConv) {
        ctx.syncTranscriptPendingApproval(latestConv);
    }
}

export function restoreOptimisticallyDismissedTranscriptApprovalExtracted(
    ctx: MobileProjectsTranscriptLiveUiContext,
    approval: QaapAgentApprovalRequestDTO,
): void {
    unmarkAgentApprovalOptimisticallyResolved(approval.id);
    if (!ctx.host.cachedAgentApprovals.some(item => item.id === approval.id)) {
        ctx.host.cachedAgentApprovals = [...ctx.host.cachedAgentApprovals, approval];
    }
    ctx.lastInlineApprovalSyncKey = undefined;
    const latestConv = ctx.host.transcriptLastConv;
    if (latestConv && (latestConv.id === approval.conversationId || latestConv.id === approval.parentConversationId)) {
        ctx.syncTranscriptPendingApproval(latestConv);
    }
}

export function syncTranscriptPendingApprovalExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): void {
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        const pending = resolveTranscriptInlineApproval(ctx.host.cachedAgentApprovals, conv.id);
        // Always surface a real pending store item (Allow/Deny card), even if policy reconciliation
        // thought the run was non-interactive — high-risk queue under approve-for-me depends on this.
        if (!conversationUsesInteractiveApprovals(conv) && !pending) {
            if (chatHost && ctx.lastInlineApprovalSyncKey !== undefined) {
                removeTranscriptPendingApprovalHosts(chatHost);
                ctx.lastInlineApprovalSyncKey = undefined;
            }
            if (ctx.lastMountedApprovalId !== undefined) {
                clearTranscriptPendingApprovalBar(ctx.host.transcriptComposerHost);
                ctx.lastMountedApprovalId = undefined;
            }
            return;
        }
        const pendingId = pending?.id;
        const syncKey = ctx.buildTranscriptApprovalSyncKey(chatHost, conv, pendingId);
        // A pending approval counts as mounted only while its bar is in the composer; the composer can be rebuilt or not ready yet.
        const pendingBarMounted = pendingId !== undefined && isTranscriptPendingApprovalBarMounted(ctx.host.transcriptComposerHost);
        if (syncKey === ctx.lastInlineApprovalSyncKey && pendingId === ctx.lastMountedApprovalId && (pendingId === undefined || pendingBarMounted)) {
            recordTranscriptRenderMetric('approval_sync_skipped');
            return;
        }
        recordTranscriptRenderMetric('approval_sync');
        ctx.lastInlineApprovalSyncKey = syncKey;
        if (chatHost) {
            ctx.reconcileTranscriptInlineToolApprovalCards(chatHost, conv);
        }
        if (pendingId === ctx.lastMountedApprovalId && (pendingId === undefined || pendingBarMounted)) {
            return;
        }
        ctx.lastMountedApprovalId = pendingId;
        const onSettled = (): void => {
            ctx.stopTranscriptApprovalRefresh();
            void ctx.refreshTranscriptApprovals();
            ctx.ensureTranscriptConversationRefresh();
        };
        const submitDecision = (action: 'approve' | 'approve-conversation' | 'reject'): void => {
            if (!pending) {
                return;
            }
            // Optimistically dismiss the banner and any matching inline pill card immediately so
            // Allow/Deny never feels stuck waiting for two round-trips; restore cleanly on error.
            const target = pending;
            optimisticallyDismissTranscriptApprovalExtracted(ctx, target);
            void respondToTranscriptApproval(target.id, action, {
                callbacks: {
                    onSettled,
                    onRollback: () => restoreOptimisticallyDismissedTranscriptApprovalExtracted(ctx, target),
                },
            });
        };
        mountTranscriptPendingApprovalBar(
            ctx.host.transcriptComposerHost,
            pending,
            {
                onApprove: () => submitDecision('approve'),
                onApproveConversation: () => submitDecision('approve-conversation'),
                onReject: () => submitDecision('reject'),
                onSecretSettled: onSettled,
                openConversationId: conv.id,
                listedApprovalIds: new Set(ctx.host.cachedAgentApprovals.map(item => item.id)),
                onAnswer: async answers => {
                    if (!pending) {
                        return undefined;
                    }
                    try {
                        const result = await answerAgentQuestion(pending.id, answers);
                        if (result.ok || result.expired) {
                            onSettled();
                            return undefined;
                        }
                        return result.error ?? nls.localize('qaap/mobileProjects/agentQuestionSendFailed', 'Could not send your answer. Try again.');
                    } catch {
                        return nls.localize('qaap/mobileProjects/agentQuestionSendFailed', 'Could not send your answer. Try again.');
                    }
                },
            },
        );
        if (pending && isTranscriptPendingApprovalBarMounted(ctx.host.transcriptComposerHost)) {
            scrollTranscriptPendingApprovalIntoView(ctx.host.transcriptComposerHost);
        }
}

export function buildTranscriptApprovalSyncKeyExtracted(ctx: MobileProjectsTranscriptLiveUiContext, chatHost: HTMLElement | undefined,
        conv: QaapAgentConversationDTO,
        pendingId: string | undefined,): string {
        const approvals = ctx.host.cachedAgentApprovals
            .filter(approval => approval.conversationId === conv.id)
            .map(approval => `${approval.id}:${approval.toolUseId ?? ''}:${approval.kind}`)
            .sort()
            .join(',');
        const visibleToolIds = chatHost
            ? [...chatHost.querySelectorAll<HTMLDetailsElement>(`details[${TRANSCRIPT_TOOL_USE_ID_ATTR}]`)]
                .map(pill => pill.getAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR) ?? '')
                .filter(Boolean)
                .sort()
                .join(',')
            : '';
        const mountedInlineCards = chatHost
            ? [...chatHost.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_APPROVAL_CARD_CLASS}`)]
                .map(card => card.closest<HTMLDetailsElement>(`details[${TRANSCRIPT_TOOL_USE_ID_ATTR}]`)?.getAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR) ?? '')
                .filter(Boolean)
                .sort()
                .join(',')
            : '';
        return [
            conv.id,
            conv.status,
            pendingId ?? '',
            approvals,
            visibleToolIds,
            mountedInlineCards,
        ].join('|');
}

export function reconcileTranscriptInlineToolApprovalCardsExtracted(ctx: MobileProjectsTranscriptLiveUiContext, chatHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        const pills = chatHost.querySelectorAll<HTMLDetailsElement>(`details[${TRANSCRIPT_TOOL_USE_ID_ATTR}]`);
        pills.forEach(pill => {
            const toolUseId = pill.getAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR);
            if (!toolUseId) {
                return;
            }
            const segment = ctx.findTranscriptToolSegment(conv, toolUseId);
            const shouldShow = !!segment
                && isPendingTranscriptToolSegment(segment)
                && ctx.hasPendingTranscriptToolApproval(conv.id, toolUseId);
            const card = pill.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_CLASS}`);
            if (shouldShow && !card && segment) {
                let body = pill.querySelector<HTMLElement>('.theia-mobile-agent-tool-pill-body');
                if (!body) {
                    body = document.createElement('div');
                    body.className = 'theia-mobile-agent-tool-pill-body';
                    pill.append(body);
                }
                body.prepend(ctx.host.transcriptMessagesUi.createTranscriptToolApprovalActions(conv.id, segment));
                pill.open = true;
            } else if (!shouldShow && card) {
                card.remove();
            }
        });
}

export function findTranscriptToolSegmentExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO,
        toolUseId: string,): Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }> | undefined {
        for (let i = conv.messages.length - 1; i >= 0; i--) {
            for (const segment of conv.messages[i].segments ?? []) {
                if (segment.type === 'tool' && segment.toolUseId === toolUseId) {
                    return segment;
                }
            }
        }
        return undefined;
}

export function stopTranscriptPreviewOfferRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.transcriptPreviewOfferTimer !== undefined) {
            window.clearTimeout(ctx.transcriptPreviewOfferTimer);
            ctx.transcriptPreviewOfferTimer = undefined;
        }
}

export function resolveTranscriptPreviewPollIntervalMsExtracted(ctx: MobileProjectsTranscriptLiveUiContext): number {
        return Math.min(
            TRANSCRIPT_PREVIEW_POLL_MAX_MS,
            transcriptPreviewProbeBackoffMs(
                ctx.transcriptPreviewPollMisses,
                TRANSCRIPT_PREVIEW_POLL_BASE_MS,
                TRANSCRIPT_PREVIEW_POLL_MAX_MS,
            ),
        );
}

export function scheduleTranscriptPreviewOfferRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO | undefined,
        options?: { readonly restart?: boolean },): void {
        if (!options?.restart && ctx.transcriptPreviewOfferTimer !== undefined) {
            return;
        }
        ctx.stopTranscriptPreviewOfferRefresh();
        if (!ctx.host.transcriptOpenSummaryId || !conv || !isTranscriptDocumentVisible()) {
            return;
        }
        const shouldWatch = conversationShouldWatchDevPreview(conv, window.location.origin)
            || ctx.host.transcriptPreviewRequestPending;
        const settlePollActive = conv.status !== 'streaming'
            && shouldWatch
            && (ctx.transcriptPreviewSettlePollUntil ?? 0) > Date.now();
        if (conv.status !== 'streaming' && !settlePollActive) {
            return;
        }
        if (!shouldWatch) {
            return;
        }
        ctx.transcriptPreviewOfferTimer = window.setTimeout(() => {
            ctx.transcriptPreviewOfferTimer = undefined;
            void ctx.refreshTranscriptPreviewOffer(conv);
        }, ctx.transcriptPreviewPollIntervalMs);
}

export async function refreshTranscriptPreviewOfferExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO | undefined ): Promise<void> {
        if (!conv || !ctx.host.transcriptOpenSummaryId || !isTranscriptDocumentVisible()) {
            return;
        }
        try {
            ctx.kickoffTranscriptDevPreviewBootstrap(conv);
            const readyUrl = await ctx.resolveReadyTranscriptPreviewUrl(conv);
            ctx.transcriptPreviewPollMisses = nextTranscriptPreviewPollMisses(
                ctx.transcriptPreviewPollMisses,
                readyUrl,
                ctx.transcriptPreviewOfferAnnouncedUrl,
            );
            ctx.transcriptPreviewPollIntervalMs = ctx.transcriptPreviewPollMisses === 0
                ? TRANSCRIPT_PREVIEW_POLL_BASE_MS
                : ctx.resolveTranscriptPreviewPollIntervalMs();
            if (readyUrl) {
                await ctx.openReadyTranscriptPreviewUrl(readyUrl, conv);
                const project = ctx.host.transcriptOpenProject;
                if (project && project.previewUrl !== readyUrl) {
                    const updated = { ...project, previewUrl: readyUrl };
                    ctx.host.transcriptOpenProject = updated;
                    void ctx.host.projectsService.recordProjectPreviewUrl(updated, readyUrl).catch(() => undefined);
                }
            } else {
                const bootstrap = ctx.host.projectBootstrap;
                if (bootstrap) {
                    void ctx.maybeReportTranscriptPreviewBootstrapFailure(conv, bootstrap);
                }
            }
        } catch {
            /* best-effort */
        } finally {
            const shouldWatch = conversationShouldWatchDevPreview(conv, window.location.origin)
                || ctx.host.transcriptPreviewRequestPending;
            const keepPolling = conv.status === 'streaming'
                ? shouldWatch
                : shouldWatch && (ctx.transcriptPreviewSettlePollUntil ?? 0) > Date.now();
            if (keepPolling) {
                ctx.scheduleTranscriptPreviewOfferRefresh(conv);
            }
        }
}

export async function resolveReadyTranscriptPreviewUrlExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): Promise<string | undefined> {
        const fromTool = findLatestReadyPreviewToolUrl(conv);
        if (fromTool) {
            return normalizePreviewUrlForSameOrigin(fromTool.url);
        }
        if (isQaapAgentDrivenPreviewCached()) {
            // Phase 3: no legacy default-port sweeps or prose URL scraping when agent-driven preview is active.
            return undefined;
        }
        const readyUrl = await resolveReadyTranscriptPreviewUrlFromProbe(
            conv,
            port => probeQaapDevPreviewPort(port),
            window.location.origin,
        );
        return readyUrl ? normalizePreviewUrlForSameOrigin(readyUrl) : undefined;
}

export function ensureTranscriptConversationRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        const context = ctx.resolveTranscriptRefreshContext();
        if (!context || !ctx.isWatchingOpenTranscript(context.summary.id)) {
            ctx.stopTranscriptVisualVerificationPoll();
            // Leaving the conversation: a trailing refetch must not fire for a transcript no longer open.
            ctx.transcriptRefetchThrottle.cancelAll();
            return;
        }
        const wasPolling = ctx.transcriptVisualVerificationPollTimer !== undefined
            || ctx.transcriptVisualVerificationPollUntil !== undefined;
        if (context.summary.visualVerificationPending) {
            ctx.scheduleTranscriptVisualVerificationPoll(context.summary.id);
        } else {
            ctx.stopTranscriptVisualVerificationPoll();
            // Pending cleared while we were watching — paint evidence in place immediately.
            if (wasPolling) {
                void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
            }
        }
        // A new task opens as the `pending-new-chat-*` placeholder; after submit the open id is the
        // created task but the controller (and transcriptScheduleRefresh) still watch the
        // placeholder, so every refresh/poll was a no-op until a tab switch. Re-watch the real id.
        const controller = ctx.transcriptLiveController;
        if (!ctx.host.transcriptScheduleRefresh || !controller?.isWatchingConversation(context.summary.id)) {
            ctx.scheduleTranscriptConversationRefresh(context.project, context.summary, context.chatHost);
            ctx.ensureTranscriptLiveController().ensureActivePoll();
            void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
            return;
        }
        const liveStatus = ctx.host.transcriptLastConv?.status ?? context.summary.status;
        if (liveStatus === 'streaming') {
            controller.ensureActivePoll();
            ctx.host.transcriptScheduleRefresh();
            return;
        }
        // Settled turn: every detail tick used to force a GET and re-arm the submit grace poll. Now a
        // settled conversation refetches only when its visible state changed, at most once per throttle
        // window. Pending visual evidence keeps the forced refresh. Interactive approvals (the default policy)
        // do not: they have their own poll, and this runs on every change of ANY conversation.
        const conv = ctx.host.transcriptLastConv;
        if (context.summary.visualVerificationPending === true) {
            controller.ensureActivePoll();
            void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
            return;
        }
        const conversationId = context.summary.id;
        const stateKey = `${liveStatus}|${conv?.updatedAt ?? context.summary.updatedAt}`;
        const throttle = ctx.transcriptRefetchThrottle;
        if (!throttle.hasStateChanged(conversationId, stateKey)) {
            return;
        }
        const delayMs = throttle.delayMs(conversationId);
        if (delayMs > 0) {
            // Window still open: one trailing refetch replaces any pending one, so the change is not lost.
            throttle.scheduleTrailing(conversationId, delayMs, stateKey, () => {
                void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
            });
            return;
        }
        throttle.markIssued(conversationId, stateKey);
        void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
}

export function scheduleTranscriptVisualVerificationPollExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string): void {
        if (ctx.transcriptVisualVerificationPollTimer !== undefined) {
            return;
        }
        ctx.transcriptVisualVerificationPollUntil = Date.now() + TRANSCRIPT_VISUAL_VERIFICATION_POLL_BUDGET_MS;
        const tick = (): void => {
            ctx.transcriptVisualVerificationPollTimer = undefined;
            if (!ctx.isWatchingOpenTranscript(conversationId)) {
                ctx.stopTranscriptVisualVerificationPoll();
                return;
            }
            const summary = ctx.host.transcriptOpenSummary;
            if (!summary || summary.id !== conversationId || !summary.visualVerificationPending) {
                // Capture completed (or summary dropped) — one final forcePoll so the open
                // transcript swaps "Processing…" for the real screenshot/video without a remount.
                ctx.stopTranscriptVisualVerificationPoll();
                void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
                return;
            }
            if ((ctx.transcriptVisualVerificationPollUntil ?? 0) <= Date.now()) {
                ctx.stopTranscriptVisualVerificationPoll();
                void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
                return;
            }
            void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
            ctx.transcriptVisualVerificationPollTimer = window.setTimeout(tick, TRANSCRIPT_VISUAL_VERIFICATION_POLL_MS);
        };
        ctx.transcriptVisualVerificationPollTimer = window.setTimeout(tick, TRANSCRIPT_VISUAL_VERIFICATION_POLL_MS);
}

export function stopTranscriptVisualVerificationPollExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.transcriptVisualVerificationPollTimer !== undefined) {
            window.clearTimeout(ctx.transcriptVisualVerificationPollTimer);
            ctx.transcriptVisualVerificationPollTimer = undefined;
        }
        ctx.transcriptVisualVerificationPollUntil = undefined;
}
