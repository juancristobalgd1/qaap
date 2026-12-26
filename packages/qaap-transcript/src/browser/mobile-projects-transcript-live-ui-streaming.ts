import type { MobileProjectsTranscriptLiveUiContext } from './mobile-projects-transcript-live-ui-context';
// Extracted from mobile-projects-transcript-live-ui.ts

import { TRANSCRIPT_PREVIEW_POLL_BASE_MS } from './mobile-projects-transcript-live-ui';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    collectDeliveredUserMessageIds,
    keepComputerQueueOnly,
    isPendingUserMessageDelivered,
} from '@theia/qaap-shared-core/lib/common/qaap-pending-user-messages-merge';
import { conversationUsesInteractiveApprovals } from '@theia/qaap-shared-core/lib/common/qaap-agent-interactive-approvals';
import { resolveMessagePreviewText } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-content';
import { resolveThreadPreviewRoot } from '@theia/qaap-shared-core/lib/common/qaap-thread-preview-root';
import { excerptTranscriptThought } from '../common/qaap-agent-transcript-segments';
import {
    conversationAwaitingDevPreview,
    conversationMayAutoOpenTranscriptPreview,
    conversationRequestsDevPreview,
    conversationShouldKickoffDevPreviewBootstrap,
    conversationShouldWatchDevPreview,
    messageRequestsDevPreview,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import {
    buildTranscriptPreviewBootstrapFailureReason,
    shouldReportTranscriptPreviewBootstrapFailure,
    toTranscriptPreviewBootstrapSnapshot,
} from '../common/qaap-transcript-preview-bootstrap-failure';
import { agentActivityField, isLastTurnCancelled, reportPreviewBootstrapFailure } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { qaapStopAck } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import { overlayPendingStopOnConversation } from '../common/qaap-transcript-stop-overlay';
import { agentMessageHasVisualVerificationMarker } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { ensureTranscriptDevPreview } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import type { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import {
    mergeConversationTranscriptFingerprint,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { isTranscriptDocumentVisible } from '../common/qaap-transcript-document-visibility';
import { scheduleTranscriptIdleWork } from '../common/qaap-transcript-idle-scheduler';
import { isTranscriptAgentExecutionBusy, resolveTranscriptEffectiveStatus, isConversationTurnVisuallySettled, resolveQaapSettledPreviewRequestAction } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { noteTranscriptSecretCardDocumentExtracted } from './mobile-projects-transcript-live-ui-timeline';
import { conversationAwaitsQuestionCard, conversationAwaitsSecretCard } from '../common/qaap-transcript-approval-inline';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { fetchQaapPreviewConfig, isQaapAgentDrivenPreviewCached } from '@theia/qaap-shared-core/lib/browser/qaap-agent-preview-client';
import { findLatestReadyPreviewToolUrl } from './mobile-preview-tool-card';
import { TRANSCRIPT_COMPOSER_ACTIVITY_DEBOUNCE_MS } from './mobile-projects-transcript-live-ui';

export function applyTranscriptSseRenderExtracted(ctx: MobileProjectsTranscriptLiveUiContext, incoming: QaapAgentConversationDTO,
    eventMessage: QaapAgentMessageDTO,): void {
    const chatHost = ctx.resolveActiveTranscriptChatHost();
    // While a Stop is unacknowledged a frame may still say `streaming`: keep the stopped state.
    const next = qaapStopAck.isStopOverlayActive(incoming.id) ? overlayPendingStopOnConversation(incoming) : incoming;
    const prevConv = ctx.host.transcriptLastConv;
    // Prefer the open summary's settled status so post-settle visual evidence rebuilds
    // the agent row (pending chip → img/video) instead of a streaming text patch. Never
    // downgrade a brand-new user turn (e.g. a drained queue batch starting right after idle).
    const openStatus = ctx.host.transcriptOpenSummary?.status;
    let renderConv = eventMessage.role === 'agent'
        && openStatus
        && openStatus !== 'streaming'
        && next.status === 'streaming'
        ? { ...next, status: openStatus }
        : next;
    // Coalesced SSE frames can be queued before a user submit / cancel / pending-queued event
    // updates `transcriptLastConv.pendingUserMessages`. Carry the fresher queue state forward
    // while still dropping any pending messages already delivered in `renderConv.messages`.
    if (prevConv && prevConv.id === renderConv.id) {
        const deliveredIds = collectDeliveredUserMessageIds(renderConv.messages);
        const freshPending = prevConv.pendingUserMessages?.filter(item => !isPendingUserMessageDelivered(item, deliveredIds));
        renderConv = {
            ...renderConv,
            pendingUserMessages: freshPending?.length ? freshPending : undefined,
            pendingUserMessagesPaused: freshPending?.length ? prevConv.pendingUserMessagesPaused : undefined,
        };
    }
    renderConv = keepComputerQueueOnly(renderConv, ctx.host.conversations?.findSummaryById?.(renderConv.id)?.handoff?.live);
    if (!chatHost) {
        // Keep memory/cache in sync even while the chat host is briefly detached
        // during Agents Hub remount — so the next paint / final visual poll sees evidence.
        ctx.host.transcriptLastConv = renderConv;
        ctx.host.transcriptLastFingerprint = mergeConversationTranscriptFingerprint(prevConv, renderConv);
        ctx.cacheTranscriptConversation(renderConv);
        if (agentMessageHasVisualVerificationMarker(eventMessage)) {
            ctx.scheduleSseDeltaResync();
        }
        return;
    }
    // Paint BEFORE publishing the snapshot: the streaming patcher diffs the incoming
    // conv against `transcriptLastConv`, so publishing first makes prev === next and
    // turns every coalesced flush into a skipped no-op — streaming then only reaches
    // the DOM through the uncoalesced summary/poll paths (the flicker-heavy ones).
    ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, renderConv);
    ctx.host.transcriptLastConv = renderConv;
    // Publish the fingerprint BEFORE caching: `cacheTranscriptConversation` re-enters
    // the thread-store document subscriber synchronously, and with the fingerprint
    // already current its self-echo guard exits without duplicate render/timer work.
    ctx.host.transcriptLastFingerprint = mergeConversationTranscriptFingerprint(prevConv, renderConv);
    ctx.cacheTranscriptConversation(renderConv);
    ctx.host.conversations?.recordSubmitLatencyMark(renderConv.id, 'first_transcript_delta_rendered');
    if (renderConv.status === 'streaming') {
        ctx.touchTranscriptSemanticProgressFromConversation(renderConv);
    } else {
        ctx.clearTranscriptSemanticProgressClock();
    }
    noteTranscriptSecretCardDocumentExtracted(ctx, renderConv);
    if ((conversationUsesInteractiveApprovals(renderConv) || conversationAwaitsSecretCard(renderConv) || conversationAwaitsQuestionCard(renderConv))
        && ctx.host.transcriptApprovalRefreshTimer === undefined) {
        ctx.syncTranscriptPendingApproval(renderConv);
        ctx.scheduleTranscriptApprovalRefresh();
    }
    ctx.ensureTranscriptDevPreviewWatch(renderConv);
    ctx.maybeSyncTranscriptVisuallySettledChrome(renderConv);
    if (ctx.host.transcriptOpenSummary) {
        ctx.host.transcriptOpenSummary = {
            ...ctx.host.transcriptOpenSummary,
            status: renderConv.status,
            updatedAt: renderConv.updatedAt,
            lastMessageRole: eventMessage.role,
            lastAgentActivityAt: agentActivityField(renderConv, renderConv.status).lastAgentActivityAt,
            lastMessagePreview: excerptTranscriptThought(
                resolveMessagePreviewText(eventMessage),
                160,
            ),
            ...(agentMessageHasVisualVerificationMarker(eventMessage)
                ? { visualVerificationPending: undefined }
                : {}),
        };
        if (ctx.host.transcriptComposerSummary?.id === renderConv.id) {
            ctx.host.transcriptComposerSummary = ctx.host.transcriptOpenSummary;
        }
    }
    if (renderConv.status === 'streaming') {
        if (ctx.host.transcriptLastStatus !== 'streaming') {
            ctx.host.transcriptLastStatus = 'streaming';
            ctx.reconcileConversationListSummary(renderConv);
            ctx.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            ctx.host.transcriptComposerSendRefresh?.();
            ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
        }
        ctx.scheduleTranscriptComposerActivityRefresh(renderConv);
    }
}

export function scheduleTranscriptComposerActivityRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): void {
    if (!isTranscriptDocumentVisible()) {
        return;
    }
    if (ctx.transcriptComposerActivityTimer !== undefined) {
        return;
    }
    ctx.transcriptComposerActivityTimer = window.setTimeout(() => {
        ctx.transcriptComposerActivityTimer = undefined;
        if (!isTranscriptDocumentVisible()) {
            return;
        }
        ctx.transcriptComposerActivityIdleHandle?.cancel();
        ctx.transcriptComposerActivityIdleHandle = scheduleTranscriptIdleWork(() => {
            ctx.transcriptComposerActivityIdleHandle = undefined;
            const latest = ctx.host.transcriptLastConv;
            if (latest?.id === conv.id) {
                ctx.host.transcriptStickyComposerUi.refreshTranscriptComposerActivityIfNeeded(latest);
            }
        }, { when: isTranscriptDocumentVisible });
    }, TRANSCRIPT_COMPOSER_ACTIVITY_DEBOUNCE_MS);
}

export function stopTranscriptComposerActivityRefreshExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
    if (ctx.transcriptComposerActivityTimer !== undefined) {
        window.clearTimeout(ctx.transcriptComposerActivityTimer);
        ctx.transcriptComposerActivityTimer = undefined;
    }
    ctx.transcriptComposerActivityIdleHandle?.cancel();
    ctx.transcriptComposerActivityIdleHandle = undefined;
}

export function syncTranscriptConversationSettledChromeExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
    const project = ctx.host.transcriptOpenProject;
    const summary = ctx.host.transcriptOpenSummary;
    if (!project || !summary || !ctx.isActiveTranscriptConversation(summary.id)) {
        return;
    }
    if (ctx.host.transcriptLastConv?.id === summary.id) {
        ctx.host.transcriptOpenSummary = ctx.reconcileConversationListSummary(ctx.host.transcriptLastConv);
    }
    const backendStreaming = ctx.host.transcriptLastConv?.status === 'streaming';
    const effectivelyStreaming = ctx.host.transcriptLastConv
        ? resolveTranscriptEffectiveStatus(ctx.host.transcriptLastConv) === 'streaming'
        : backendStreaming;
    const previousStatus = ctx.host.transcriptLastStatus;
    if (backendStreaming) {
        if (effectivelyStreaming) {
            ctx.host.transcriptComposerSendRefresh?.();
        } else {
            ctx.host.transcriptStickyComposerUi.refreshComposerActivityStack();
            ctx.host.transcriptComposerSendRefresh?.();
        }
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
    } else if (previousStatus === 'streaming') {
        ctx.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
    } else {
        ctx.host.transcriptComposerSendRefresh?.();
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
    }
    if (ctx.host.transcriptLastConv?.id === summary.id) {
        ctx.host.transcriptLastStatus = resolveTranscriptEffectiveStatus(ctx.host.transcriptLastConv);
    }
    const settled = ctx.host.transcriptOpenSummary;
    const activeConv = ctx.host.transcriptLastConv?.id === settled?.id ? ctx.host.transcriptLastConv : undefined;
    if (settled && !isTranscriptAgentExecutionBusy(settled, activeConv)) {
        void ctx.host.transcriptStickyComposerUi.flushTranscriptFollowUpQueue(project, settled);
    }
    // The just-settled turn may have requested a screenshot/video: its `visualVerificationPending`
    // was recomputed above from the final conversation. Arm the verification poll now — the
    // capture runs server-side after the SSE stream is already torn down, so without a
    // surface-independent poll the "Processing…" skeleton only resolves on a manual reload.
    if (settled?.visualVerificationPending) {
        ctx.ensureTranscriptConversationRefresh();
    }
    void ctx.finalizeTranscriptDevPreviewAfterSettle();
}

export function ensureBootstrapPreviewListenerExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
    if (ctx.bootstrapPreviewListenerInitialized || !ctx.host.projectBootstrap) {
        return;
    }
    ctx.bootstrapPreviewListenerInitialized = true;
    // While the watched conversation is still streaming, bootstrap-level auto-opens (port
    // detected / warmup / attach) must stage the "Open preview" pill instead of yanking the
    // user out of the live transcript into the mini-browser mid-turn.
    ctx.host.projectBootstrap.setPreviewAutoOpenGate(() => {
        const conv = ctx.host.transcriptLastConv;
        if (!conv || ctx.host.transcriptOpenSummaryId !== conv.id) {
            return true;
        }
        if (!conversationShouldWatchDevPreview(conv, window.location.origin)) {
            return true;
        }
        return conversationMayAutoOpenTranscriptPreview(conv);
    });
    ctx.host.projectBootstrap.onStateChange(state => {
        // Composer preview visibility follows the live bootstrap phase/dependency snapshot,
        // even when the active conversation is not currently watching for preview offers.
        ctx.host.transcriptStickyComposerUi.refreshComposerActivityStack();
        ctx.host.transcriptStickyComposerUi.refreshTranscriptPreviewLaunchStatus?.();
        const conv = ctx.host.transcriptLastConv;
        if (!conv || !ctx.host.transcriptOpenSummaryId || ctx.host.transcriptOpenSummaryId !== conv.id) {
            return;
        }
        if (!conversationShouldWatchDevPreview(conv, window.location.origin)) {
            return;
        }
        if (state.previewUrl && state.phase === 'running') {
            void ctx.openReadyTranscriptPreviewUrl(state.previewUrl, conv);
        }
    });
}

/**
 * Conversations with a preview kickoff still resolving. The offer poll ticks every ~900 ms, so
 * without this a slow `ensureTranscriptDevPreview` would be re-entered on every tick.
 */
const kickoffInFlightConversationIds = new Set<string>();

export function kickoffTranscriptDevPreviewBootstrapExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO | undefined): void {
    void fetchQaapPreviewConfig();
    if (isQaapAgentDrivenPreviewCached()) {
        // Phase 3: the model owns starting the preview via preview_start; never kick off from regex.
        return;
    }
    const bootstrap = ctx.host.projectBootstrap;
    if (!bootstrap || !conv || !conversationRequestsDevPreview(conv)
        || !conversationShouldKickoffDevPreviewBootstrap(conv)) {
        return;
    }
    if (ctx.host.transcriptPreviewRequestRunning) {
        // An explicit preview launch (`requestTranscriptPreview`) already owns the bootstrap flow.
        return;
    }
    if (kickoffInFlightConversationIds.has(conv.id)) {
        return;
    }
    const snapshot = typeof bootstrap.getStateSnapshot === 'function'
        ? bootstrap.getStateSnapshot()
        : undefined;
    const previewAlreadyRunning = snapshot?.phase === 'running' && !!snapshot?.previewUrl;
    // A previous kickoff that ran before files existed must be allowed to retry (QA-004).
    if (ctx.transcriptDevPreviewBootstrapConversationId === conv.id && previewAlreadyRunning) {
        return;
    }
    ctx.transcriptDevPreviewBootstrapConversationId = conv.id;
    const project = ctx.host.transcriptOpenProject;
    kickoffInFlightConversationIds.add(conv.id);
    void ensureTranscriptDevPreview(bootstrap, {
        conversation: conv,
        projectId: project?.id,
        workspaceRoot: resolveThreadPreviewRoot(conv, project ? ctx.host.projectsService.getProjectCwd(project) ?? conv.cwd : conv.cwd),
    }).then(readyUrl => {
        if (readyUrl && ctx.host.transcriptOpenSummaryId === conv.id) {
            void ctx.openReadyTranscriptPreviewUrl(readyUrl, conv);
            return;
        }
        void ctx.maybeReportTranscriptPreviewBootstrapFailure(conv, bootstrap);
    }).catch(() => undefined).finally(() => {
        kickoffInFlightConversationIds.delete(conv.id);
    });
}

export async function maybeReportTranscriptPreviewBootstrapFailureExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO,
    bootstrap: QaapProjectBootstrapService,): Promise<void> {
    if (!conversationRequestsDevPreview(conv) && !ctx.host.transcriptPreviewRequestPending) {
        return;
    }
    if (ctx.transcriptPreviewFailureReportedFor.has(conv.id)) {
        return;
    }
    const snapshot = toTranscriptPreviewBootstrapSnapshot(bootstrap.getStateSnapshot());
    if (!shouldReportTranscriptPreviewBootstrapFailure(snapshot, ctx.transcriptPreviewPollMisses)) {
        return;
    }
    const reason = buildTranscriptPreviewBootstrapFailureReason(snapshot);
    if (!reason) {
        return;
    }
    ctx.transcriptPreviewFailureReportedFor.add(conv.id);
    ctx.host.transcriptPreviewRequestPending = false;
    ctx.host.transcriptPreviewRequestRunning = false;
    ctx.stopTranscriptPreviewOfferRefresh();
    try {
        const updated = await reportPreviewBootstrapFailure(conv.id, reason);
        if (updated && ctx.host.transcriptOpenSummaryId === conv.id) {
            ctx.host.transcriptLastConv = updated;
            ctx.host.transcriptLastStatus = resolveTranscriptEffectiveStatus(updated);
            if (ctx.host.transcriptOpenSummary?.id === conv.id) {
                ctx.host.transcriptOpenSummary = ctx.reconcileConversationListSummary(updated);
            }
            const chatHost = ctx.resolveActiveTranscriptChatHost();
            if (chatHost) {
                ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, updated);
            }
        }
    } catch {
        /* best-effort */
    }
    ctx.host.transcriptStickyComposerUi.refreshComposerActivityStack();
    ctx.host.transcriptComposerSendRefresh?.();
    ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
    MobileSnackbar.show(reason, { duration: 8000, kind: 'warning' });
}

export async function openReadyTranscriptPreviewUrlExtracted(ctx: MobileProjectsTranscriptLiveUiContext, readyUrl: string,
    conv: QaapAgentConversationDTO | undefined,): Promise<void> {
    const normalized = normalizePreviewUrlForSameOrigin(readyUrl);
    if (ctx.transcriptPreviewOfferAnnouncedUrl === normalized) {
        return;
    }
    // Staging only: the ready URL feeds the "View preview" pill and the Preview tab, and the user
    // opens it. Switching the Work Hub to the Preview tab on its own interrupted whatever the user
    // was reading, even in a thread that once asked to run the app.
    ctx.host.stageTranscriptPreviewReadyUrl(normalized);
    ctx.transcriptPreviewOfferAnnouncedUrl = normalized;
    const project = ctx.host.transcriptOpenProject;
    if (project && ctx.host.transcriptOpenSummary) {
        ctx.host.transcriptOpenProject = { ...project, previewUrl: normalized };
    }
}

/**
 * The agent fallback runs when no start command was detected, and the agent may write
 * `.qaap/preview.json` during its turn. When that turn settles and the request still waits without
 * a URL, detection runs once more with no second agent turn: a command now found starts the
 * bootstrap, none leaves the chip on "Run app" / "No start command found". Turn end is the trigger
 * because the Work Hub has no watcher on workspace files. Every branch of the request that does not
 * wait on a running process clears `transcriptPreviewRequestPending`, so one settle relaunches at
 * most once. A request already running (owned by a Qaap launch or the agent-fallback watchdog) is
 * left alone; after a failed/cancelled turn or a user Stop the request is cleared instead, unless a
 * bootstrap is actively starting the app. See {@link resolveQaapSettledPreviewRequestAction}.
 */
export function relaunchPendingTranscriptPreviewAfterSettleExtracted(ctx: MobileProjectsTranscriptLiveUiContext): 'none' | 'keep' | 'clear' | 'relaunch' {
    const project = ctx.host.transcriptOpenProject;
    const summary = ctx.host.transcriptOpenSummary;
    const conv = ctx.host.transcriptLastConv;
    if (!project || !summary || !conv || summary.id !== conv.id) {
        return 'none';
    }
    const action = resolveQaapSettledPreviewRequestAction({
        requestPending: ctx.host.transcriptPreviewRequestPending,
        requestRunning: ctx.host.transcriptPreviewRequestRunning,
        bootstrapPhase: ctx.host.projectBootstrap?.phase,
        previewUrl: project.previewUrl,
        conversationStatus: conv.status,
        turnEndedBadly: conv.status === 'failed' || isLastTurnCancelled(conv),
        suppressedByUser: !!ctx.host.transcriptPreviewSuppressedByUser,
        canRelaunch: !!ctx.host.requestTranscriptPreview,
    });
    if (action === 'relaunch' && ctx.host.requestTranscriptPreview) {
        // Not a user click: bounded by the bootstrap's automatic-restart limit.
        void ctx.host.requestTranscriptPreview(project, summary, { allowAgentFallback: false, automatic: true });
        return action;
    }
    if (action === 'clear') {
        // The turn ended (failed, cancelled, or no launcher) and nothing will resolve the request:
        // without this the "Starting preview…" chip spins forever (QA: >4 min after the turn).
        clearTranscriptPreviewRequestExtracted(ctx);
    }
    return action;
}

/**
 * Drops a chat preview request: the chip falls back to "Run app" and the stall watchdog stops.
 * Used when the turn failed or was stopped and nothing else will resolve the request.
 */
export function clearTranscriptPreviewRequestExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
    ctx.previewStartingWatchdog.disarm();
    ctx.host.transcriptPreviewRequestPending = false;
    ctx.host.transcriptPreviewRequestRunning = false;
    ctx.host.transcriptStickyComposerUi.refreshComposerActivityStack();
    ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
}

/**
 * The watchdog found a chat request with no URL and no progress for the stall timeout: retire it
 * the same way a settled turn does. A request a Qaap launch owns (`requestRunning`) is left alone.
 */
export function onTranscriptPreviewStartStalledExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
    if (!ctx.host.transcriptPreviewRequestPending || ctx.host.transcriptPreviewRequestRunning) {
        return;
    }
    if (ctx.host.transcriptOpenProject?.previewUrl) {
        return;
    }
    clearTranscriptPreviewRequestExtracted(ctx);
}

export async function finalizeTranscriptDevPreviewAfterSettleExtracted(ctx: MobileProjectsTranscriptLiveUiContext): Promise<void> {
    const conv = ctx.host.transcriptLastConv;
    if (conv) {
        const readyToolPreview = findLatestReadyPreviewToolUrl(conv);
        if (readyToolPreview && ctx.host.transcriptOpenSummaryId === conv.id) {
            await ctx.openReadyTranscriptPreviewUrl(normalizePreviewUrlForSameOrigin(readyToolPreview.url), conv);
            if (isQaapAgentDrivenPreviewCached()) {
                return;
            }
        }
    }
    if (isQaapAgentDrivenPreviewCached()) {
        return;
    }
    const relaunchAction = relaunchPendingTranscriptPreviewAfterSettleExtracted(ctx);
    if (!conv || !conversationShouldWatchDevPreview(conv, window.location.origin)) {
        return;
    }
    ctx.transcriptPreviewSettlePollUntil = Date.now() + 45_000;
    // A settled turn is an event: probe right away at the base rate, then back off again.
    ctx.transcriptPreviewPollMisses = 0;
    ctx.transcriptPreviewPollIntervalMs = TRANSCRIPT_PREVIEW_POLL_BASE_MS;
    if (relaunchAction !== 'relaunch') {
        ctx.kickoffTranscriptDevPreviewBootstrap(conv);
    }
    await ctx.refreshTranscriptPreviewOffer(conv);
}

export function maybeActivateTranscriptDevPreviewExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO | undefined): void {
    if (!conv) {
        return;
    }
    ctx.ensureTranscriptDevPreviewWatch(conv);
}

export function ensureTranscriptDevPreviewWatchExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO,
    options?: { readonly restartPreviewPoll?: boolean },): void {
    void fetchQaapPreviewConfig();
    // Only live streaming progress keeps the stall watchdog alive; a settled turn must not reset it.
    if (conv.status === 'streaming') {
        ctx.previewStartingWatchdog.progress();
    }
    const readyToolPreview = findLatestReadyPreviewToolUrl(conv);
    if (readyToolPreview && ctx.host.transcriptOpenSummaryId === conv.id) {
        const normalizedUrl = normalizePreviewUrlForSameOrigin(readyToolPreview.url);
        if (ctx.transcriptPreviewOfferAnnouncedUrl !== normalizedUrl) {
            void ctx.openReadyTranscriptPreviewUrl(normalizedUrl, conv);
        }
    }
    if (isQaapAgentDrivenPreviewCached()) {
        return;
    }
    if (conversationRequestsDevPreview(conv) || conversationAwaitingDevPreview(conv)) {
        ctx.kickoffTranscriptDevPreviewBootstrap(conv);
    }
    if (conversationShouldWatchDevPreview(conv, window.location.origin) || ctx.host.transcriptPreviewRequestPending) {
        ctx.scheduleTranscriptPreviewOfferRefresh(conv, { restart: options?.restartPreviewPoll });
    }
}

export function onTranscriptUserMessageSubmittedExtracted(ctx: MobileProjectsTranscriptLiveUiContext, content: string, conv: QaapAgentConversationDTO): void {
    // A new message is an explicit request again: lift the user-Stop latch (set by Stop turn).
    ctx.host.transcriptPreviewSuppressedByUser = false;
    ctx.transcriptPreviewSettlePollUntil = Date.now() + 120_000;
    ctx.transcriptDevPreviewBootstrapConversationId = undefined;
    ctx.transcriptPreviewOfferAnnouncedUrl = undefined;
    ctx.transcriptPreviewFailureReportedFor.delete(conv.id);
    ctx.transcriptPreviewPollMisses = 0;
    const project = ctx.host.transcriptOpenProject;
    const summary = ctx.host.transcriptOpenSummary;
    if (!isQaapAgentDrivenPreviewCached()
        && messageRequestsDevPreview(content) && project && summary && !ctx.host.transcriptPreviewSuppressedByUser) {
        ctx.host.transcriptPreviewRequestPending = true;
        ctx.host.beginTranscriptDevPreviewRequest(project, summary);
        // A chat request only waits on the agent turn; no Qaap launch runs it. `Running` would mark
        // it as owned by a launch, so the settle relaunch/clear never fired and the chip stuck.
        ctx.host.transcriptPreviewRequestRunning = false;
        ctx.previewStartingWatchdog.arm();
    }
    if (!ctx.host.transcriptPreviewSuppressedByUser) {
        ctx.ensureTranscriptDevPreviewWatch(conv, { restartPreviewPoll: true });
    } else {
        ctx.stopTranscriptPreviewOfferRefresh();
    }
}

export function maybeSyncTranscriptVisuallySettledChromeExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): void {
    if (!ctx.isActiveTranscriptConversation(conv.id)) {
        ctx.transcriptTurnVisuallySettledActive = false;
        return;
    }
    if (conv.status === 'streaming') {
        if (conv.messages.at(-1)?.role !== 'agent' || !isConversationTurnVisuallySettled(conv)) {
            ctx.transcriptTurnVisuallySettledActive = false;
            return;
        }
        const becameVisuallySettled = !ctx.transcriptTurnVisuallySettledActive;
        if (becameVisuallySettled) {
            ctx.transcriptTurnVisuallySettledActive = true;
            const chatHost = ctx.resolveActiveTranscriptChatHost();
            if (chatHost) {
                const messageHost = ctx.host.transcriptMessagesUi.resolveTranscriptMessageHost(chatHost);
                ctx.host.transcriptMessagesUi.settleVisuallySettledAgentTranscript(messageHost, conv);
            }
            if (ctx.host.transcriptOpenSummary?.id === conv.id) {
                ctx.host.transcriptOpenSummary = ctx.reconcileConversationListSummary(conv);
            }
        }
        ctx.host.transcriptStickyComposerUi.refreshComposerActivityStack();
        ctx.host.transcriptComposerSendRefresh?.();
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
        return;
    }
    if (conv.messages.at(-1)?.role !== 'agent' || !isConversationTurnVisuallySettled(conv)) {
        ctx.transcriptTurnVisuallySettledActive = false;
        return;
    }
    if (ctx.transcriptTurnVisuallySettledActive) {
        return;
    }
    ctx.transcriptTurnVisuallySettledActive = true;
    ctx.syncTranscriptConversationSettledChrome();
}

export function resolveTranscriptRefreshContextExtracted(ctx: MobileProjectsTranscriptLiveUiContext): {
    project: MobileProjectEntry;
    summary: QaapAgentConversationSummaryDTO;
    chatHost: HTMLElement;
} | undefined {
    const project = ctx.host.transcriptOpenProject;
    const summaryId = ctx.host.transcriptOpenSummaryId;
    const chatHost = ctx.resolveActiveTranscriptChatHost();
    if (!project || !summaryId || !chatHost) {
        return undefined;
    }
    const summary = ctx.host.conversationIndexUi.conversationsForProject(project).find(c => c.id === summaryId)
        ?? ctx.host.transcriptOpenSummary;
    if (!summary) {
        return undefined;
    }
    return { project, summary, chatHost };
}

