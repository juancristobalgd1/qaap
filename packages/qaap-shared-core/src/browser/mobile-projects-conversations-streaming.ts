import type { MobileProjectsConversationsContext } from './mobile-projects-conversations-context';
// Extracted from mobile-projects-conversations.ts

import URI from '@theia/core/lib/common/uri';
import {
    excerptConversationMessageError,
    type QaapAgentConversationSummaryDTO,
} from '../common/qaap-agent-conversation-client';
import {
    countCompressedWireFields,
    logQaapStreamMetrics,
} from '../common/qaap-agent-stream-metrics';
import {
    expandAgentMessageForWire,
    expandAgentMessageWireDelta,
} from '../common/qaap-agent-message-wire-compress';
import type { QaapAgentMessageWireDelta } from '../common/qaap-agent-message-wire-delta';
import { resolveMessagePreviewText } from '../common/qaap-agent-message-content';
import { isSuccessfulAgentTurn } from '../common/qaap-agent-turn-outcome';
import { goalLoopSummaryFields } from '../common/qaap-agent-goal-loop-labels';
import { withQaapRemoteLiveState } from '../common/qaap-remote-control-ui-model';
import { normalizeCwd } from './mobile-projects-active-tasks';
import { SSE_RECONNECT_BASE_MS, SSE_RECONNECT_MAX_MS, resolveWebSocketReconnectDelayMs } from './mobile-projects-conversations';
import { resolveQaapRetryBackoffDelayMs } from '@theia/qaap-adapters/lib/common/qaap-retry-backoff';
import { refreshControlPlaneConnectionToken } from './qaap-ws-connection-token-refresh';
import type { ConversationMessageDeltaEvent, ConversationMessageEvent, ConversationServerEvent } from './mobile-projects-conversations';
import type { BinaryBuffer } from '@theia/core/lib/common/buffer';

export function dispatchServerPayloadExtracted(ctx: MobileProjectsConversationsContext, payload: ConversationServerEvent): void {
        switch (payload.type) {
            case 'snapshot':
                if (ctx.wsSnapshotFallbackHandle !== undefined) {
                    window.clearTimeout(ctx.wsSnapshotFallbackHandle);
                    ctx.wsSnapshotFallbackHandle = undefined;
                }
                ctx.applyConversationGroups(payload.groups);
                return;
            case 'resync':
                // Protocol v2: same payload as a snapshot (the cursor was already taken by the live feed).
                if (ctx.wsSnapshotFallbackHandle !== undefined) {
                    window.clearTimeout(ctx.wsSnapshotFallbackHandle);
                    ctx.wsSnapshotFallbackHandle = undefined;
                }
                ctx.applyConversationGroups(payload.groups);
                return;
            case 'resumed':
                // Protocol v2: the hello was answered by replay, so the reconnect needs no snapshot.
                if (ctx.wsSnapshotFallbackHandle !== undefined) {
                    window.clearTimeout(ctx.wsSnapshotFallbackHandle);
                    ctx.wsSnapshotFallbackHandle = undefined;
                }
                if (ctx.snapshotState !== 'ready') {
                    ctx.snapshotState = 'ready';
                    ctx.emitConversationChange({ kind: 'snapshot' });
                }
                return;
            case 'created':
            case 'updated': {
                if (ctx.deletedConversationIds.has(payload.conversation.id)) {
                    return;
                }
                const result = ctx.upsert(payload.conversation);
                ctx.recordClientStreamMetrics(payload);
                ctx.emitConversationChange({
                    kind: payload.type,
                    conversationId: payload.conversation.id,
                    cwd: payload.conversation.cwd,
                    changedFields: result.changedFields,
                    listOrderChanged: result.listOrderChanged,
                });
                return;
            }
            case 'message':
                void ctx.dispatchLiveMessage(payload);
                return;
            case 'message_delta':
                void ctx.dispatchLiveMessageDelta(payload);
                return;
            case 'deleted': {
                const cwd = normalizeCwd(payload.cwd);
                ctx.deletedConversationIds.add(payload.conversationId);
                ctx.threadStore.removeSummary(payload.conversationId, cwd);
                ctx.emitConversationChange({
                    kind: 'deleted',
                    conversationId: payload.conversationId,
                    cwd: payload.cwd,
                });
                return;
            }
            case 'pending-queued':
            case 'pending-drained':
                // Same-session queue mutations: refresh list badges + open transcript footers.
                ctx.onDidReceivePendingQueueEmitter.fire(payload);
                ctx.emitConversationChange({
                    kind: 'updated',
                    conversationId: payload.conversationId,
                    cwd: payload.cwd,
                });
                return;
            case 'goal_loop': {
                // `updated` carries the same fields, but its summary can lose a same-tick merge
                // against a newer streaming row; patch the loop fields onto the stored summary.
                const current = ctx.threadStore.getSummary(payload.conversationId);
                if (!current || ctx.deletedConversationIds.has(payload.conversationId)) {
                    return;
                }
                const result = ctx.upsert({ ...current, ...goalLoopSummaryFields(payload.goalLoop) });
                ctx.emitConversationChange({
                    kind: 'updated',
                    conversationId: payload.conversationId,
                    cwd: payload.cwd,
                    changedFields: result.changedFields,
                    listOrderChanged: result.listOrderChanged,
                });
                return;
            }
            case 'secret_pending': {
                // Only the live flag moved: patch it onto the stored summary, and tell the open transcript about that
                // change alone (its approval poll starts or stops on it).
                const current = ctx.threadStore.getSummary(payload.conversationId);
                if (!current || ctx.deletedConversationIds.has(payload.conversationId)) {
                    return;
                }
                const pending = payload.secretRequestPending === true;
                if ((current.secretRequestPending === true) === pending) {
                    return;
                }
                const result = ctx.upsert({ ...current, secretRequestPending: pending ? true : undefined });
                ctx.emitConversationChange({
                    kind: 'updated',
                    conversationId: payload.conversationId,
                    cwd: payload.cwd,
                    changedFields: result.changedFields,
                    listOrderChanged: result.listOrderChanged,
                });
                return;
            }
            case 'remote_live': {
                // A task running on a linked computer: patch its live state and the summary fields it carries. It never
                // fires `updated` for the conversation as a whole; the messages themselves come as `message` events.
                const current = ctx.threadStore.getSummary(payload.conversationId);
                if (!current || ctx.deletedConversationIds.has(payload.conversationId)) {
                    return;
                }
                const next = withQaapRemoteLiveState({
                    ...current,
                    title: payload.title,
                    // The pushes of one task arrive in order, so this is the newest state whatever its time says: messages carry
                    // the computer's clock and may be newer than the cloud copy, and an older time would lose the end of the turn.
                    updatedAt: Math.max(current.updatedAt ?? 0, payload.updatedAt),
                    messageCount: payload.messageCount,
                    lastMessagePreview: payload.lastMessagePreview,
                    lastMessageRole: payload.lastMessageRole,
                    lastTurnCancelled: payload.lastTurnCancelled,
                    lastTurnBlocked: payload.lastTurnBlocked,
                }, payload.live);
                const result = ctx.upsert(next);
                ctx.emitConversationChange({
                    kind: 'updated',
                    conversationId: payload.conversationId,
                    cwd: payload.cwd,
                    changedFields: result.changedFields,
                    listOrderChanged: result.listOrderChanged,
                });
                return;
            }
            case 'pong':
            case 'heartbeat':
                // Transport-liveness frames carry no conversation payload — they only prove the
                // socket is alive so the transcript can avoid a false "connection dropped" timeout.
                ctx.onDidReceiveTransportActivityEmitter.fire();
                return;
            default:
                return;
        }
}

export function scheduleWebSocketReconnectExtracted(ctx: MobileProjectsConversationsContext): void {
        if (ctx.wsReconnectHandle !== undefined || typeof WebSocket === 'undefined') {
            return;
        }
        // Best-effort refresh of the control-plane connection token cookie before opening the next
        // socket so tabs left open across a deploy do not race a slow health GET on reconnect.
        const refreshed = refreshControlPlaneConnectionToken();
        const delay = resolveWebSocketReconnectDelayMs(ctx.wsReconnectAttempt);
        ctx.wsReconnectAttempt++;
        ctx.wsReconnectHandle = window.setTimeout(() => {
            ctx.wsReconnectHandle = undefined;
            void refreshed.finally(() => {
                if (ctx.wsReconnectHandle === undefined) {
                    ctx.openWebSocket();
                }
            });
        }, delay);
}

export function scheduleSseReconnectExtracted(ctx: MobileProjectsConversationsContext): void {
        if (ctx.sseReconnectHandle !== undefined || ctx.transport === 'ws') {
            return;
        }
        ctx.closeSse();
        ctx.lastPrimeFromAllAt = 0;
        if (ctx.snapshotState !== 'reconnecting') {
            ctx.snapshotState = 'reconnecting';
            ctx.emitConversationChange({ kind: 'snapshot' });
        }
        const delayMs = resolveQaapRetryBackoffDelayMs(ctx.sseReconnectAttempt++, {
            baseDelayMs: SSE_RECONNECT_BASE_MS,
            maxDelayMs: SSE_RECONNECT_MAX_MS,
        });
        ctx.sseReconnectHandle = window.setTimeout(() => {
            ctx.sseReconnectHandle = undefined;
            ctx.openSseStream();
            void ctx.primeFromAll();
        }, delayMs);
}

export function closeWebSocketExtracted(ctx: MobileProjectsConversationsContext): void {
        ctx.socket?.close();
        ctx.socket = undefined;
        if (ctx.transport === 'ws') {
            ctx.transport = 'none';
        }
}

export function closeSseExtracted(ctx: MobileProjectsConversationsContext): void {
        ctx.source?.close();
        ctx.source = undefined;
        if (ctx.transport === 'sse') {
            ctx.transport = 'none';
        }
}

export function clearReconnectTimersExtracted(ctx: MobileProjectsConversationsContext): void {
        if (ctx.sseReconnectHandle !== undefined) {
            window.clearTimeout(ctx.sseReconnectHandle);
            ctx.sseReconnectHandle = undefined;
        }
        if (ctx.wsReconnectHandle !== undefined) {
            window.clearTimeout(ctx.wsReconnectHandle);
            ctx.wsReconnectHandle = undefined;
        }
}

/** How long a frame may take to decompress before it is dropped, so that it cannot hold back the frames behind it. */
export const LIVE_FRAME_EXPANSION_TIMEOUT_MS = 10_000;

/** `expansion`, rejected if it has not settled in time. The dropped frame leaves a gap, which the client resyncs. */
function settleInTime<T>(expansion: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = Promise.race([
        expansion,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('live frame expansion timed out')), LIVE_FRAME_EXPANSION_TIMEOUT_MS);
        }),
    ]).finally(() => clearTimeout(timer));
    // Handled here: it may reject before its turn in the arrival order comes.
    settled.catch(() => undefined);
    return settled;
}

/** Per conversation, the last live frame still being expanded or applied. */
const liveFrameTails = new WeakMap<MobileProjectsConversationsContext, Map<string, Promise<void>>>();

/**
 * Applies the frames of a conversation in the order they arrived: inflating a compressed one takes
 * longer than a plain one, which would otherwise overtake it and leave a hole in the text.
 */
function applyInArrivalOrder(ctx: MobileProjectsConversationsContext, conversationId: string, apply: () => Promise<void>): Promise<void> {
    let tails = liveFrameTails.get(ctx);
    if (!tails) {
        tails = new Map();
        liveFrameTails.set(ctx, tails);
    }
    const previous = tails.get(conversationId);
    const run: Promise<void> = (previous ? previous.then(apply) : apply())
        .catch(() => {
            /* drop payloads the browser cannot decompress */
        })
        .then(() => {
            if (tails.get(conversationId) === run) {
                tails.delete(conversationId);
            }
        });
    tails.set(conversationId, run);
    return run;
}

export function dispatchLiveMessageExtracted(ctx: MobileProjectsConversationsContext, payload: ConversationMessageEvent): Promise<void> {
        const expansion = settleInTime(expandAgentMessageForWire(payload.message));
        return applyInArrivalOrder(ctx, payload.conversationId, async () => {
            const message = await expansion;
            const expanded: ConversationMessageEvent = message === payload.message
                ? payload
                : { ...payload, message };
            ctx.recordClientStreamMetrics(payload, expanded);
            ctx.onDidReceiveMessageEmitter.fire(expanded);
            ctx.refreshSummaryFromLiveMessage(expanded);
        });
}

export function dispatchLiveMessageDeltaExtracted(ctx: MobileProjectsConversationsContext, payload: ConversationMessageDeltaEvent): Promise<void> {
        const expansion = settleInTime(expandAgentMessageWireDelta(payload.delta));
        return applyInArrivalOrder(ctx, payload.conversationId, async () => {
            const delta = await expansion;
            const expanded: ConversationMessageDeltaEvent = delta === payload.delta
                ? payload
                : { ...payload, delta };
            ctx.recordClientStreamMetrics(payload, expanded);
            ctx.onDidReceiveMessageEmitter.fire(expanded);
            ctx.refreshSummaryFromLiveDelta(expanded);
        });
}

export function recordClientStreamMetricsExtracted(ctx: MobileProjectsConversationsContext, wirePayload: ConversationServerEvent,
        expandedPayload?: ConversationServerEvent,): void {
        if (wirePayload.type !== 'message'
            && wirePayload.type !== 'message_delta'
            && wirePayload.type !== 'updated') {
            return;
        }
        const conversationId = wirePayload.type === 'updated'
            ? wirePayload.conversation.id
            : wirePayload.type === 'message' || wirePayload.type === 'message_delta'
                ? wirePayload.conversationId
                : undefined;
        if (!conversationId) {
            return;
        }
        if (wirePayload.type === 'updated' && wirePayload.conversation.status === 'streaming') {
            ctx.streamMetrics.setTransport(conversationId, ctx.transport === 'ws' ? 'ws' : 'sse');
        }
        ctx.streamMetrics.recordWireEvent(conversationId, wirePayload.type, wirePayload, {
            uncompressedPayload: expandedPayload,
            compressedFieldCount: countCompressedWireFields(wirePayload),
        });
        if (wirePayload.type === 'updated' && wirePayload.conversation.status !== 'streaming') {
            logQaapStreamMetrics(ctx.streamMetrics.finishTurn(conversationId));
        }
}

export function refreshSummaryFromLiveMessageExtracted(ctx: MobileProjectsConversationsContext, payload: ConversationMessageEvent): void {
        // Keep cached documents fresh for non-active conversations so the
        // transcript hydrates instantly when the user switches back.
        ctx.threadStore.appendLiveMessage(payload.conversationId, payload.message, payload.seq, payload.prevSeq);
        const existing = ctx.threadStore.findSummaryById(payload.conversationId);
        if (!existing) {
            ctx.emitConversationChange({
                kind: 'message',
                conversationId: payload.conversationId,
                cwd: payload.cwd,
            });
            return;
        }
        const startsNewUserTurn = payload.message.role === 'user'
            && payload.message.createdAt >= existing.updatedAt;
        const updated: QaapAgentConversationSummaryDTO = {
            ...existing,
            status: startsNewUserTurn ? 'streaming' : existing.status,
            updatedAt: Math.max(existing.updatedAt, payload.message.createdAt),
            messageCount: payload.message.role === existing.lastMessageRole
                ? existing.messageCount
                : existing.messageCount + 1,
            lastMessagePreview: excerpt(resolveMessagePreviewText(payload.message)),
            lastMessageRole: payload.message.role,
            lastAgentActivityAt: payload.message.role === 'agent'
                ? Math.max(existing.lastAgentActivityAt ?? 0, payload.message.createdAt, payload.message.runFinishedAt ?? 0)
                : undefined,
            // A live reply that completed its turn keeps no stored failure (see qaap-agent-turn-outcome).
            lastMessageError: payload.message.error?.trim() && !isSuccessfulAgentTurn({}, payload.message)
                ? excerptConversationMessageError(payload.message.error)
                : undefined,
        };
        const result = ctx.upsert(updated);
        ctx.emitConversationChange({
            kind: 'message',
            conversationId: payload.conversationId,
            cwd: payload.cwd,
            changedFields: result.changedFields,
            listOrderChanged: result.listOrderChanged,
        });
}

export function refreshSummaryFromLiveDeltaExtracted(ctx: MobileProjectsConversationsContext, payload: ConversationMessageDeltaEvent): void {
        const existing = ctx.threadStore.findSummaryById(payload.conversationId);
        if (!existing) {
            ctx.emitConversationChange({
                kind: 'message_delta',
                conversationId: payload.conversationId,
                cwd: payload.cwd,
            });
            return;
        }
        ctx.threadStore.applyWireDelta(payload.conversationId, payload.messageId, payload.delta, payload.seq, payload.prevSeq);
        const previewDelta = ctx.resolvePreviewDelta(payload.delta);
        const updated: QaapAgentConversationSummaryDTO = {
            ...existing,
            // Only bump `updatedAt` to `Date.now()` while the summary is already streaming; bumping
            // a stale `idle` summary to wall-clock `now` makes `preferQaapConversationSummary`
            // reject subsequent server `updated(streaming)` events for the rest of the turn.
            updatedAt: existing.status === 'streaming' ? Date.now() : existing.updatedAt,
            ...(previewDelta
                ? { lastMessagePreview: excerpt(`${existing.lastMessagePreview ?? ''}${previewDelta}`) }
                : {}),
        };
        const result = ctx.upsert(updated);
        ctx.emitConversationChange({
            kind: 'message_delta',
            conversationId: payload.conversationId,
            cwd: payload.cwd,
            changedFields: result.changedFields,
            listOrderChanged: result.listOrderChanged,
        });
}

export function resolvePreviewDeltaExtracted(ctx: MobileProjectsConversationsContext, delta: QaapAgentMessageWireDelta): string | undefined {
        switch (delta.kind) {
            case 'append_content':
            case 'append_segment_text':
                return delta.text;
            case 'message_start':
            case 'replace':
                return resolveMessagePreviewText(delta.message);
            case 'patch_tool':
            case 'append_segment':
            case 'append_trace_event':
            case 'patch_trace_event':
            case 'noop':
                return undefined;
            default: {
                const exhaustive: never = delta;
                return exhaustive;
            }
        }
}

export function markStreamingTransportsExtracted(ctx: MobileProjectsConversationsContext, transport: 'ws' | 'sse'): void {
        for (const conversation of ctx.threadStore.listStreamingSummaries()) {
            ctx.streamMetrics.setTransport(conversation.id, transport);
        }
}

export function findTheiaSummaryExtracted(ctx: MobileProjectsConversationsContext, id: string): QaapAgentConversationSummaryDTO | undefined {
        for (const list of ctx.theiaByCwd.values()) {
            const found = list.find(c => c.id === id);
            if (found) {
                return found;
            }
        }
        return undefined;
}

export async function readJsonExtracted<T>(ctx: MobileProjectsConversationsContext, uri: URI): Promise<T | undefined> {
        try {
            const content = await ctx.fileService.readFile(uri);
            return JSON.parse(bufferToString(content.value)) as T;
        } catch {
            return undefined;
        }
}

function excerpt(text: string | undefined): string {
    const clean = (text ?? '').replace(/\s+/g, ' ').trim();
    return clean.length > 160 ? `${clean.slice(0, 157)}…` : clean;
}

function bufferToString(buffer: BinaryBuffer | { toString(): string }): string {
    return buffer.toString();
}
