import type { MobileProjectsTranscriptLiveUiContext } from './mobile-projects-transcript-live-ui-context';
// Extracted from mobile-projects-transcript-live-ui.ts

import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { applyAgentMessageWireDelta } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import { advanceQaapLiveDocumentSeq } from '@theia/qaap-shared-core/lib/common/qaap-live-feed-cursor';
import { resolveQaapTurnStopPreviewRequestAction } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import {
    advanceTranscriptSemanticProgressClock,
    resolveTranscriptStreamingAgentSegments,
    seedTranscriptSemanticProgressClock,
} from '../common/qaap-transcript-semantic-progress';
import type {
    ConversationLiveMessageEvent,
    ConversationPendingQueueEvent,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import {
    collectDeliveredUserMessageIds,
    keepComputerQueueOnly,
    isPendingUserMessageDelivered,
} from '@theia/qaap-shared-core/lib/common/qaap-pending-user-messages-merge';
import {
    applyConversationMessageDelta,
    canApplySseMessageDelta,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-sse-delta';
import {
    mergeConversationTranscriptFingerprint,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { isTranscriptDocumentVisible } from '../common/qaap-transcript-document-visibility';
import { appendOptimisticStoppedTurnRow, applyOptimisticRunCancelToConversation } from '../common/qaap-transcript-run-cancel';
import { resolveTranscriptStreamingCoalesceDelayMs } from '../common/qaap-transcript-streaming-coalesce';
import {
    recordTranscriptRenderMetric,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import { isTranscriptScrollNearBottom } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-user-scroll-pin';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { TRANSCRIPT_SSE_COALESCE_RAF } from './mobile-projects-transcript-live-ui';
import { markTranscriptConversationRetryOptimistic } from '../common/qaap-transcript-turn-recovery';
import { syncOpenTranscriptTaskPlanCard } from './qaap-transcript-task-plan-card';
import { syncOpenTranscriptBackgroundJobsRow } from './qaap-transcript-background-jobs-row';
import { noteTranscriptSecretCardDocumentExtracted } from './mobile-projects-transcript-live-ui-timeline';

export function touchTranscriptSemanticProgressFromConversationExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): void {
        const segments = resolveTranscriptStreamingAgentSegments(conv);
        const next = advanceTranscriptSemanticProgressClock(segments, {
            at: ctx.host.transcriptLastStreamProgressAt,
            key: ctx.host.transcriptLastSemanticProgressKey,
        });
        ctx.host.transcriptLastStreamProgressAt = next.at;
        ctx.host.transcriptLastSemanticProgressKey = next.key;
}

export function clearTranscriptSemanticProgressClockExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        ctx.host.transcriptLastStreamProgressAt = undefined;
        ctx.host.transcriptLastSemanticProgressKey = undefined;
        ctx.host.transcriptLastTransportEventAt = undefined;
}

export function seedTranscriptSemanticProgressClockExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        const seeded = seedTranscriptSemanticProgressClock();
        ctx.host.transcriptLastStreamProgressAt = seeded.at;
        ctx.host.transcriptLastSemanticProgressKey = seeded.key;
        ctx.host.transcriptLastTransportEventAt = seeded.at;
}

export function readOpenTranscriptRollbackSnapshotExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string): QaapAgentConversationDTO | undefined {
        const conv = ctx.host.transcriptLastConv;
        const source = conv?.id === conversationId
            ? conv
            : ctx.peekCachedOpenTranscript(conversationId);
        if (!source) {
            return undefined;
        }
        return { ...source, messages: [...source.messages] };
}

export function restoreOpenTranscriptSnapshotExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conv: QaapAgentConversationDTO): void {
        ctx.host.transcriptLastConv = conv;
        ctx.host.transcriptLastFingerprint = undefined;
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (chatHost) {
            ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, conv);
        }
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
}

/**
 * Stop of the open turn: a preview request that only waits on the agent is cleared at once, so the
 * composer chip returns to "Run app" without waiting for an agent reply. A real Qaap bootstrap keeps
 * running (its chip stays cancelable). A cleared request is latched as user-stopped so the settle
 * relaunch does not start it again; the next submitted message lifts the latch.
 */
function applyTurnStopPreviewRequestExtracted(ctx: MobileProjectsTranscriptLiveUiContext, summary: QaapAgentConversationSummaryDTO): void {
        const isOpen = ctx.host.transcriptOpenSummary?.id === summary.id || ctx.host.transcriptLastConv?.id === summary.id;
        if (!isOpen) {
            return;
        }
        const action = resolveQaapTurnStopPreviewRequestAction({
            requestPending: ctx.host.transcriptPreviewRequestPending,
            requestRunning: ctx.host.transcriptPreviewRequestRunning,
            bootstrapPhase: ctx.host.projectBootstrap?.phase,
            previewUrl: ctx.host.transcriptOpenProject?.previewUrl,
        });
        if (action !== 'clear') {
            return;
        }
        ctx.host.transcriptPreviewRequestPending = false;
        ctx.host.transcriptPreviewRequestRunning = false;
        ctx.host.transcriptPreviewSuppressedByUser = true;
        ctx.host.transcriptStickyComposerUi.refreshComposerActivityStack();
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
}

export function applyOptimisticConversationCancelExtracted(ctx: MobileProjectsTranscriptLiveUiContext, summary: QaapAgentConversationSummaryDTO): void {
        applyTurnStopPreviewRequestExtracted(ctx, summary);
        const conv = ctx.host.transcriptLastConv;
        console.warn(`[qaap-stop] optimistic conv=${summary.id} last=${conv?.id ?? '-'} lastStatus=${conv?.status ?? '-'} messages=${conv?.messages.length ?? 0} chatHost=${ctx.resolveActiveTranscriptChatHost() ? 'yes' : 'no'}`);
        if (!conv || conv.id !== summary.id) {
            return;
        }
        // A coalesced SSE snapshot built before the Stop still reads `streaming`: flushing it after
        // this optimistic idle repainted the stopped turn as working ("Preparing the response…").
        if (ctx.pendingSseRenderConv?.id === summary.id) {
            ctx.pendingSseRenderConv = undefined;
        }
        // The stopped runs get their "Turn cancelled." row now; the server's answer replaces this snapshot.
        const optimistic: QaapAgentConversationDTO = {
            ...appendOptimisticStoppedTurnRow(applyOptimisticRunCancelToConversation(conv)),
            status: 'idle',
            updatedAt: Date.now(),
        };
        ctx.host.transcriptLastConv = optimistic;
        ctx.host.transcriptLastFingerprint = undefined;
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (chatHost) {
            ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, optimistic);
        }
        ctx.scheduleTranscriptComposerActivityRefresh(optimistic);
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
        ctx.host.transcriptComposerSendRefresh?.();
        // A Stop ends the turn like any settle: run the settled chrome, which also dispatches the
        // composer's queued follow-ups. The live controller only does this on a streaming→idle
        // transition of its own copy; when that copy was not `streaming` at Stop time nothing
        // flushed, and the queue sat on "will send when the agent finishes" with the agent stopped.
        // Idempotent with the controller's settle (the flush is guarded by its in-flight flag).
        ctx.syncTranscriptConversationSettledChrome();
}

export function applyOptimisticRunCancelExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string, messageId: string): void {
        const conv = ctx.host.transcriptLastConv;
        if (!conv || conv.id !== conversationId) {
            return;
        }
        const optimistic = applyOptimisticRunCancelToConversation(conv, messageId);
        ctx.host.transcriptLastConv = optimistic;
        ctx.host.transcriptLastFingerprint = undefined;
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (chatHost) {
            ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, optimistic);
        }
}

export function applyOptimisticStreamTimeoutRetryExtracted(ctx: MobileProjectsTranscriptLiveUiContext, summary: QaapAgentConversationSummaryDTO): void {
        ctx.seedTranscriptSemanticProgressClock();
        ctx.transcriptTurnVisuallySettledActive = false;
        const conv = ctx.host.transcriptLastConv;
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (!chatHost || !conv || conv.id !== summary.id) {
            return;
        }
        const optimistic: QaapAgentConversationDTO = { ...conv, status: 'streaming' };
        ctx.host.transcriptLastConv = optimistic;
        ctx.host.transcriptLastFingerprint = undefined;
        ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, optimistic);
        ctx.scheduleTranscriptComposerActivityRefresh(optimistic);
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
}

export function applyOptimisticFailedTaskRetryExtracted(ctx: MobileProjectsTranscriptLiveUiContext, summary: QaapAgentConversationSummaryDTO): void {
        ctx.seedTranscriptSemanticProgressClock();
        ctx.transcriptTurnVisuallySettledActive = false;
        const conv = ctx.readOpenTranscriptRollbackSnapshot(summary.id);
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (!chatHost || !conv) {
            return;
        }
        const optimistic = markTranscriptConversationRetryOptimistic(conv);
        ctx.host.transcriptLastConv = optimistic;
        ctx.host.transcriptLastFingerprint = undefined;
        ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, optimistic);
        ctx.scheduleTranscriptComposerActivityRefresh(optimistic);
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
}

export async function resyncOpenTranscriptStreamAfterTimeoutExtracted(ctx: MobileProjectsTranscriptLiveUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (chatHost) {
            ctx.scheduleTranscriptConversationRefresh(project, summary, chatHost);
        }
        await ctx.refreshOpenTranscriptConversation({ forcePoll: true });
}

export function ensureVisibilityResumeListenerExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.visibilityResumeListenerInstalled || typeof document === 'undefined') {
            return;
        }
        ctx.visibilityResumeListenerInstalled = true;
        document.addEventListener('visibilitychange', () => {
            if (!isTranscriptDocumentVisible()) {
                ctx.pauseTranscriptBackgroundRenders();
                return;
            }
            const conv = ctx.host.transcriptLastConv;
            if (!conv || !ctx.isActiveTranscriptConversation(conv.id)) {
                return;
            }
            if (conv.status === 'streaming') {
                ctx.scheduleTranscriptComposerActivityRefresh(conv);
                // No `restart`: each render restarted the probe timer, so a 10-port sweep kept firing.
                ctx.scheduleTranscriptPreviewOfferRefresh(conv);
                if (ctx.pendingSseRenderConv) {
                    ctx.schedulePendingSseRender();
                }
            }
        });
}

/** The fallback-model turn and model each live host last adopted: follows multi-hop fallbacks without overriding a manual pick. */
const adoptedTurnFallbackByHost = new WeakMap<object, { readonly messageId: string; readonly modelKey: string }>();

function composerModelIdentityKey(model: { readonly vendor?: string; readonly modelId?: string } | undefined): string {
    return `${model?.vendor ?? ''}::${model?.modelId ?? ''}`;
}

/**
 * When the server re-ran a user turn on a fallback model, the composer follows it for THIS conversation:
 * the composer's model becomes the model that actually runs, so the next follow-up is sent with it.
 * If a dead pick chains through a second fallback hop on the same turn, the composer follows that hop too
 * (unless the user manually switched the composer away from the previously adopted model).
 */
export function adoptTurnFallbackModelExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string, message: QaapAgentMessageDTO): void {
        const host = ctx.host;
        const fallbackModel = message.turnAgentModel;
        if (message.role !== 'user' || !message.fallbackFromModel || !fallbackModel) {
            return;
        }
        const previous = adoptedTurnFallbackByHost.get(host);
        const continuingSameTurn = previous?.messageId === message.id;
        // Only a dead pick moves the composer initially. A turn that merely failed transiently keeps the pick:
        // the notice still says it was re-run, but the user's model choice is left alone. Once we already
        // moved the composer away from a dead pick on this turn, follow later hops so it is never stranded
        // on a failed intermediate fallback model.
        if (!continuingSameTurn && message.fallbackReason !== 'model-unavailable') {
            return;
        }
        const conv = host.transcriptLastConv;
        const project = host.transcriptOpenProject;
        const summary = host.transcriptOpenSummary;
        if (!conv || !project || !summary || conv.id !== conversationId || summary.id !== conversationId) {
            return;
        }
        if (host.transcriptComposerPrefsConvId !== conversationId || !host.applyTranscriptComposerPrefsFromConversation) {
            return;
        }
        const current = host.transcriptComposerAgentModel;
        const currentKey = composerModelIdentityKey(current);
        const nextKey = composerModelIdentityKey(fallbackModel);
        if (currentKey === nextKey) {
            return;
        }
        if (continuingSameTurn && currentKey !== previous.modelKey) {
            return;
        }
        adoptedTurnFallbackByHost.set(host, { messageId: message.id, modelKey: nextKey });
        host.applyTranscriptComposerPrefsFromConversation({
            ...conv,
            agentModel: fallbackModel,
            qaiqModel: fallbackModel,
        }, project, summary);
}

export function handleTranscriptSseMessageExtracted(ctx: MobileProjectsTranscriptLiveUiContext, event: ConversationLiveMessageEvent): void {
        if (!ctx.isActiveTranscriptConversation(event.conversationId)) {
            return;
        }
        ctx.touchTranscriptTransportEvent();
        ctx.agUiLiveBridge.onLiveMessage(event);
        const message = ctx.resolveLiveSseMessage(event);
        if (message) {
            adoptTurnFallbackModelExtracted(ctx, event.conversationId, message);
        }
        if (!message) {
            // Wire delta against a message the local snapshot never received (e.g. its
            // message_start was dropped) — silently skipping would wedge the transcript
            // for the rest of the turn, so re-sync once via GET instead.
            ctx.scheduleSseDeltaResync();
            return;
        }
        const base = resolveLiveSseBase(ctx, event.conversationId);
        const baseSeq = base?.seq;
        if (!canApplySseMessageDelta(base, event.conversationId, message)) {
            ctx.scheduleSseDeltaResync();
            return;
        }
        const applied = applyConversationMessageDelta(base, message);
        // This snapshot is cached again once painted: it must say it includes this frame, or the live
        // cursor takes it for a stale GET and refetches the whole transcript.
        const seq = advanceQaapLiveDocumentSeq(baseSeq, event.seq, event.prevSeq);
        if (applied === base) {
            // Nothing to paint, but the frame counts: for the open snapshot and for one still waiting for its paint.
            if (seq !== baseSeq && base === ctx.host.transcriptLastConv) {
                ctx.host.transcriptLastConv = { ...base, seq };
            }
            const pending = ctx.pendingSseRenderConv;
            if (pending?.id === base.id) {
                const pendingSeq = (pending as { readonly seq?: number }).seq;
                const nextPendingSeq = advanceQaapLiveDocumentSeq(pendingSeq, event.seq, event.prevSeq);
                if (nextPendingSeq !== pendingSeq) {
                    ctx.pendingSseRenderConv = { ...pending, seq: nextPendingSeq } as typeof pending;
                }
            }
            return;
        }
        // `applied` spreads `base`, so it already carries `baseSeq`.
        const next = seq === baseSeq ? applied : { ...applied, seq };
        ctx.ensureTranscriptLiveController().markSseDeltaApplied();
        ctx.agUiLiveBridge.afterMessageUpdated(event.conversationId, message);
        if (TRANSCRIPT_SSE_COALESCE_RAF) {
            ctx.pendingSseRenderConv = next;
            ctx.schedulePendingSseRender();
            return;
        }
        ctx.applyTranscriptSseRender(next, message);
}

/**
 * Apply a live `pending-queued` or `pending-drained` SSE event directly to the open transcript
 * so queue changes appear and clear immediately during streaming (without being skipped by the
 * 12s SSE refetch grace window).
 */
export function handleTranscriptPendingQueueEventExtracted(
        ctx: MobileProjectsTranscriptLiveUiContext,
        event: ConversationPendingQueueEvent,
): void {
        if (!ctx.isActiveTranscriptConversation(event.conversationId)) {
            return;
        }
        ctx.touchTranscriptTransportEvent();
        const base = ctx.host.transcriptLastConv;
        if (!base || base.id !== event.conversationId) {
            void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
            return;
        }
        let nextPending = base.pendingUserMessages ?? [];
        if (event.type === 'pending-queued') {
            const deliveredIds = collectDeliveredUserMessageIds(base.messages);
            if (!isPendingUserMessageDelivered(event.message, deliveredIds)) {
                const existingIndex = nextPending.findIndex(item =>
                    item.id === event.message.id
                    || (!!event.message.clientMessageId && (
                        item.clientMessageId === event.message.clientMessageId
                        || item.id === event.message.clientMessageId
                    ))
                );
                if (existingIndex >= 0) {
                    nextPending = nextPending.map((item, idx) => (idx === existingIndex ? event.message : item));
                } else {
                    nextPending = [...nextPending, event.message];
                }
            }
        } else {
            const drainedIds = new Set<string>([
                ...(event.drainedMessageIds ?? []),
                ...(event.drainedClientMessageIds ?? []),
            ]);
            if (drainedIds.size > 0) {
                nextPending = nextPending.filter(item =>
                    !drainedIds.has(item.id)
                    && !(item.clientMessageId && drainedIds.has(item.clientMessageId))
                );
            } else if (event.drainedCount > 0) {
                nextPending = nextPending.slice(Math.min(event.drainedCount, nextPending.length));
            }
        }
        const next: QaapAgentConversationDTO = {
            ...base,
            pendingUserMessages: nextPending.length > 0 ? nextPending : undefined,
            pendingUserMessagesPaused: nextPending.length > 0 ? base.pendingUserMessagesPaused : undefined,
        };
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (chatHost) {
            ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, next);
        }
        ctx.host.transcriptLastConv = next;
        ctx.host.transcriptLastFingerprint = mergeConversationTranscriptFingerprint(base, next);
        ctx.cacheTranscriptConversation(next);
        if (event.type === 'pending-drained') {
            // Re-sync once via GET so the drained user message and new turn are never missed
            // if the accompanying SSE `message` frame was dropped.
            void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
        }
}

export function scheduleSseDeltaResyncExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.sseDeltaResyncTimer !== undefined) {
            return;
        }
        // Coalesce resync requests: the trailing GET waits out the per-conversation throttle window.
        const conversationId = ctx.host.transcriptOpenSummaryId;
        const throttle = ctx.transcriptRefetchThrottle;
        const delayMs = Math.max(250, conversationId ? throttle.delayMs(conversationId) : 0);
        ctx.sseDeltaResyncTimer = window.setTimeout(() => {
            ctx.sseDeltaResyncTimer = undefined;
            if (conversationId) {
                throttle.markIssued(conversationId);
            }
            void ctx.refreshOpenTranscriptConversation({ forcePoll: true });
        }, delayMs);
}

/**
 * The snapshot a live frame applies to: the painted one, or the newer store document that waits for the
 * coalesced flush (see {@link deferStoreDocumentToPendingSseRender}).
 */
function resolveLiveSseBase(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string): QaapAgentConversationDTO | undefined {
        const pending = ctx.pendingSseRenderConv;
        return pending && pending === ctx.deferredStoreDocument && pending.id === conversationId
            ? pending
            : ctx.host.transcriptLastConv;
}

/**
 * A live frame reaches the open transcript twice: the SSE handler queues a coalesced paint, then the thread store
 * applies the same frame and notifies its document subscriber. Painting there too ran the whole transcript patch
 * synchronously for every token, so a long answer kept a phone's main thread busy all the time. When a paint of this
 * conversation is already queued, hand it the store document (the newest one) and paint once. Returns `false` when the
 * subscriber must paint itself: nothing queued (hidden page, HTTP refresh) or the turn is starting or settling.
 */
function deferStoreDocumentToPendingSseRender(ctx: MobileProjectsTranscriptLiveUiContext, document: QaapAgentConversationDTO): boolean {
        if (!ctx.sseRenderRafId && ctx.sseRenderTimer === undefined) {
            return false;
        }
        if (ctx.pendingSseRenderConv?.id !== document.id
            || ctx.pendingSseRenderConv.status !== 'streaming'
            || document.status !== 'streaming'
            || ctx.host.transcriptLastConv?.id !== document.id
            || ctx.host.transcriptLastStatus !== 'streaming'
            || !document.messages.length) {
            return false;
        }
        ctx.pendingSseRenderConv = document;
        ctx.deferredStoreDocument = document;
        return true;
}

export function resolveLiveSseMessageExtracted(ctx: MobileProjectsTranscriptLiveUiContext, event: ConversationLiveMessageEvent): QaapAgentMessageDTO | undefined {
        if (event.type === 'message') {
            return event.message;
        }
        const base = resolveLiveSseBase(ctx, event.conversationId);
        if (!base) {
            return undefined;
        }
        if (event.delta.kind === 'message_start' || event.delta.kind === 'replace') {
            return event.delta.message;
        }
        const patched = applyAgentMessageWireDelta(base, event.delta);
        return patched;
}

export function pauseTranscriptBackgroundRendersExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (ctx.sseRenderRafId) {
            cancelAnimationFrame(ctx.sseRenderRafId);
            ctx.sseRenderRafId = 0;
        }
        if (ctx.sseRenderTimer !== undefined) {
            window.clearTimeout(ctx.sseRenderTimer);
            ctx.sseRenderTimer = undefined;
        }
        ctx.transcriptComposerActivityIdleHandle?.cancel();
        ctx.transcriptComposerActivityIdleHandle = undefined;
}

export function schedulePendingSseRenderExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        if (!isTranscriptDocumentVisible()) {
            return;
        }
        recordTranscriptRenderMetric('sse_scheduled');
        // Fast-path: if a rAF or coalesce timer is already pending, skip the synchronous
        // layout read (`isActiveTranscriptNearBottom`) until the scheduled flush runs.
        if (ctx.sseRenderRafId || ctx.sseRenderTimer !== undefined) {
            return;
        }
        const nearBottom = ctx.isActiveTranscriptNearBottom();
        const delayMs = resolveTranscriptStreamingCoalesceDelayMs(nearBottom);
        if (delayMs === 0) {
            ctx.sseRenderRafId = requestAnimationFrame(() => ctx.flushPendingSseRender());
            return;
        }
        ctx.sseRenderTimer = window.setTimeout(() => {
            ctx.sseRenderTimer = undefined;
            ctx.flushPendingSseRender();
        }, delayMs);
}

export function isActiveTranscriptNearBottomExtracted(ctx: MobileProjectsTranscriptLiveUiContext): boolean {
        const chatHost = ctx.resolveActiveTranscriptChatHost();
        if (!chatHost) {
            return true;
        }
        const list = ctx.host.transcriptUi.activeList;
        if (list?.active) {
            return list.isNearBottom();
        }
        const messageHost = ctx.host.transcriptMessagesUi.resolveTranscriptMessageHost(chatHost);
        return isTranscriptScrollNearBottom(
            messageHost.scrollTop,
            messageHost.clientHeight,
            messageHost.scrollHeight,
        );
}

export function flushPendingSseRenderExtracted(ctx: MobileProjectsTranscriptLiveUiContext): void {
        ctx.sseRenderRafId = 0;
        if (ctx.sseRenderTimer !== undefined) {
            window.clearTimeout(ctx.sseRenderTimer);
            ctx.sseRenderTimer = undefined;
        }
        if (!isTranscriptDocumentVisible()) {
            return;
        }
        const next = ctx.pendingSseRenderConv;
        if (!next) {
            return;
        }
        recordTranscriptRenderMetric('sse_flushed');
        const fromStore = next === ctx.deferredStoreDocument;
        ctx.pendingSseRenderConv = undefined;
        ctx.deferredStoreDocument = undefined;
        const lastMessage = next.messages.at(-1);
        if (!lastMessage) {
            return;
        }
        ctx.applyTranscriptSseRender(next, lastMessage);
        if (fromStore) {
            // The store subscriber asks for it after every paint of its own.
            ctx.scheduleTranscriptApprovalRefresh();
        }
}

export function bindOpenTranscriptThreadStoreExtracted(ctx: MobileProjectsTranscriptLiveUiContext, conversationId: string): void {
        ctx.threadStoreSummaryDispose.dispose();
        const conversations = ctx.host.conversations;
        if (!conversations) {
            ctx.threadStoreSummaryDispose = Disposable.NULL;
            return;
        }
        const summaryDispose = conversations.threadStore.subscribe<QaapAgentConversationSummaryDTO | undefined>(
            summary => {
                if (ctx.host.transcriptOpenSummary?.id !== conversationId) {
                    return;
                }
                if (summary) {
                    const previousVisualPending = ctx.host.transcriptOpenSummary.visualVerificationPending ?? false;
                    const nextVisualPending = summary.visualVerificationPending ?? false;
                    const handoffChanged = ctx.host.transcriptOpenSummary.handoff?.state !== summary.handoff?.state
                        || ctx.host.transcriptOpenSummary.handoff?.epoch !== summary.handoff?.epoch
                        || JSON.stringify(ctx.host.transcriptOpenSummary.handoff?.pendingDevice) !== JSON.stringify(summary.handoff?.pendingDevice)
                        || JSON.stringify(ctx.host.transcriptOpenSummary.handoff?.movedToDevice) !== JSON.stringify(summary.handoff?.movedToDevice)
                        // A `remote_live` push changes only `live` (its changedFields do not list it): compare it, or the status line stays stale.
                        || JSON.stringify(ctx.host.transcriptOpenSummary.handoff?.live) !== JSON.stringify(summary.handoff?.live);
                    const liveTurnFieldsChanged = JSON.stringify(ctx.host.transcriptOpenSummary.turnPhase) !== JSON.stringify(summary.turnPhase)
                        || ctx.host.transcriptOpenSummary.discardCheckpointId !== summary.discardCheckpointId
                        || handoffChanged;
                    ctx.host.transcriptOpenSummary = {
                        ...ctx.host.transcriptOpenSummary,
                        ...summary,
                        // `visualVerificationPending` is omitted (not set to false) once the
                        // capture lands, so a plain spread would leave a stale `true` pinned
                        // forever — take the flag verbatim from the authoritative summary.
                        visualVerificationPending: summary.visualVerificationPending,
                        pullRequestWatch: summary.pullRequestWatch,
                        // Omitted once the last job ends: assign verbatim so a cleared field does not stick.
                        backgroundJobs: summary.backgroundJobs,
                        // Desktop ↔ cloud lease: verbatim too (a conversation brought back keeps `handoff`, but stay exact).
                        handoff: summary.handoff,
                    };
                    if (ctx.host.transcriptComposerSummary?.id === conversationId) {
                        ctx.host.transcriptComposerSummary = {
                            ...ctx.host.transcriptComposerSummary,
                            ...summary,
                            visualVerificationPending: summary.visualVerificationPending,
                            pullRequestWatch: summary.pullRequestWatch,
                            backgroundJobs: summary.backgroundJobs,
                            handoff: summary.handoff,
                        };
                    }
                    // A settled turn that emitted `[QAAP capture]`/`[QAAP record]` flips this
                    // flag on/off through summary events — the capture runs server-side after
                    // the SSE stream ends. Kick the verification poll on any change so the
                    // skeleton chip swaps to the real screenshot/video in place; without this
                    // the evidence only surfaced after a manual page reload.
                    if (nextVisualPending !== previousVisualPending) {
                        ctx.ensureTranscriptConversationRefresh();
                    }
                    // Automatic verification phase / "Discard changes" offer live on the document,
                    // not in agent output: patch the open conversation now (live footer reads it)
                    // and refetch so the transcript re-renders the accordion chrome.
                    if (liveTurnFieldsChanged) {
                        const open = ctx.host.transcriptLastConv;
                        if (open?.id === conversationId) {
                            const patched: QaapAgentConversationDTO = {
                                ...open,
                                turnPhase: summary.turnPhase,
                                discardCheckpointId: summary.discardCheckpointId,
                                ...(handoffChanged && summary.handoff ? { handoff: { ...open.handoff, ...summary.handoff } } : {}),
                            };
                            // The computer says nothing waits any more: its rows go now, whatever event or answer was missed.
                            const next = keepComputerQueueOnly(patched);
                            const queueHost = next !== patched ? ctx.resolveActiveTranscriptChatHost() : undefined;
                            if (queueHost) {
                                ctx.host.transcriptMessagesUi.renderTranscriptMessages(queueHost, next);
                                ctx.host.transcriptLastFingerprint = ctx.conversationTranscriptFingerprint(next);
                            }
                            ctx.host.transcriptLastConv = next;
                        }
                        ctx.ensureTranscriptConversationRefresh();
                    }
                }
                const activeChatHost = ctx.resolveActiveTranscriptChatHost();
                syncOpenTranscriptTaskPlanCard(ctx.host, activeChatHost);
                syncOpenTranscriptBackgroundJobsRow(ctx.host, activeChatHost);
            },
            snapshot => snapshot.summariesById.get(conversationId),
            conversationId,
        );
        const documentDispose = conversations.threadStore.subscribe<QaapAgentConversationDTO | undefined>(
            stored => {
                if (!stored || stored.id !== conversationId || !ctx.isActiveTranscriptConversation(conversationId)) {
                    return;
                }
                const document = keepComputerQueueOnly(stored, conversations.threadStore.getSummary?.(conversationId)?.handoff?.live);
                // Self-echo of the SSE flush that just cached this exact snapshot — it
                // already rendered and published the fingerprint. Skip without paying
                // any fingerprint work at all.
                if (document === ctx.host.transcriptLastConv && ctx.host.transcriptLastFingerprint !== undefined) {
                    return;
                }
                if (deferStoreDocumentToPendingSseRender(ctx, document)) {
                    return;
                }
                // Tail-only merge (prefix cache) instead of the O(messages × segments)
                // full build — this subscriber fires on the streaming hot path.
                const fingerprint = mergeConversationTranscriptFingerprint(ctx.host.transcriptLastConv, document);
                if (ctx.host.transcriptLastFingerprint === fingerprint) {
                    ctx.host.transcriptLastConv = document;
                    return;
                }
                const chatHost = ctx.resolveActiveTranscriptChatHost();
                if (!chatHost) {
                    return;
                }
                ctx.host.transcriptLastFingerprint = fingerprint;
                ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, document);
                ctx.host.transcriptLastConv = document;
                noteTranscriptSecretCardDocumentExtracted(ctx, document);
                if (document.status === 'streaming') {
                    if (ctx.host.transcriptLastStatus !== 'streaming') {
                        ctx.host.transcriptLastStatus = 'streaming';
                        ctx.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                        ctx.host.transcriptComposerSendRefresh?.();
                        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
                    }
                    ctx.touchTranscriptSemanticProgressFromConversation(document);
                    ctx.scheduleTranscriptComposerActivityRefresh(document);
                    ctx.scheduleTranscriptApprovalRefresh();
                    ctx.maybeActivateTranscriptDevPreview(document);
                } else {
                    ctx.clearTranscriptSemanticProgressClock();
                }
            },
            snapshot => snapshot.document,
            conversationId,
        );
        // Live protocol v2 only streams message events for focused threads: the open transcript is focused
        // for as long as this binding lives (re-binding or closing the transcript disposes it).
        const focusDispose = conversations.focusThread?.(conversationId) ?? Disposable.NULL;
        ctx.threadStoreSummaryDispose = new DisposableCollection(summaryDispose, documentDispose, focusDispose);
}

