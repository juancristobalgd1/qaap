import type { MobileProjectsConversationsContext } from './mobile-projects-conversations-context';
// Extracted from mobile-projects-conversations.ts

import URI from '@theia/core/lib/common/uri';
import {
    QAAP_AGENT_CONVERSATION_WS_PATH,
    QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
    cancelConversation,
    getConversation,
    listAllConversationGroupsSnapshot,
    mergeConversationTailWithLoadedOlder,
    registerConversationLiveCancel,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '../common/qaap-agent-conversation-client';
import { isQaapWorkHubPerfProbeEnabled } from '../common/qaap-work-hub-perf-probe';
import {
    type QaapTurnLatencyMark,
} from '../common/qaap-agent-stream-metrics';
import {
    type QaapConversationChangeEvent,
} from '../common/qaap-conversation-change';
import { backfillConversationTraceEvents } from '../common/qaap-transcript-trace-backfill';
import { QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID } from '../common/qaap-agents-hub-landing';
import { cwdMatchesProject, lookupByCwd, normalizeCwd } from './mobile-projects-active-tasks';
import { sortConversations } from './mobile-projects-conversations';
import { PRIME_FROM_ALL_TTL_MS, STREAM_URL } from './mobile-projects-conversations';
import type { QaapLiveFeedFrame } from '../common/qaap-live-feed-cursor';
import { ensureLiveFeedExtracted, routeLiveFrameExtracted } from './mobile-projects-conversations-live';
import { normalizeAgentMessageContentForDisplay } from '../common/qaap-agent-message-content';
import type { QaapAgentMessageDTO } from '../common/qaap-agent-conversation-client';

export function recordSubmitLatencyMarkExtracted(ctx: MobileProjectsConversationsContext, conversationId: string | undefined, mark: QaapTurnLatencyMark, at?: number): void {
        ctx.streamMetrics.recordLatencyMark(conversationId, mark, at);
        if (!conversationId) {
            return;
        }
        const marks = ctx.submitLatencyMarks.get(conversationId) ?? {};
        if (marks[mark] === undefined) {
            marks[mark] = at ?? Date.now();
            ctx.submitLatencyMarks.set(conversationId, marks);
        }
}

export function getSubmitLatencyMarksExtracted(ctx: MobileProjectsConversationsContext, conversationId: string | undefined): Partial<Record<QaapTurnLatencyMark, number>> | undefined {
        if (!conversationId) {
            return undefined;
        }
        const marks = ctx.submitLatencyMarks.get(conversationId);
        return marks ? { ...marks } : undefined;
}

export function startExtracted(ctx: MobileProjectsConversationsContext): void {
        if (ctx.started) {
            return;
        }
        ctx.started = true;
        ctx.liveCancelDispose = registerConversationLiveCancel(id => ctx.cancelConversationLive(id));
        ctx.openWebSocket();
        ctx.installVisibilityReconnect();
}

export function perfProbeSeedSummariesExtracted(ctx: MobileProjectsConversationsContext, cwd: string, summaries: readonly QaapAgentConversationSummaryDTO[]): void {
        if (!isQaapWorkHubPerfProbeEnabled()) {
            return;
        }
        ctx.perfProbeByCwd.set(normalizeCwd(cwd), sortConversations([...summaries]));
}

export function perfProbeTickStreamingSummariesExtracted(ctx: MobileProjectsConversationsContext, cwd: string): void {
        if (!isQaapWorkHubPerfProbeEnabled()) {
            return;
        }
        const key = normalizeCwd(cwd);
        const list = ctx.perfProbeByCwd.get(key) ?? [];
        const next = list.map(summary => summary.status === 'streaming'
            ? {
                ...summary,
                turnProgressCurrent: (summary.turnProgressCurrent ?? 0) + 1,
                updatedAt: summary.updatedAt + 1,
            }
            : summary);
        ctx.perfProbeByCwd.set(key, sortConversations(next));
        ctx.emitConversationChange({ kind: 'updated' });
}

export function schedulePrimeFromAllExtracted(ctx: MobileProjectsConversationsContext): void {
        // Collapse redundant primes (boot warms + SSE/WS open listeners fire together); live
        // events reconcile anything that changes inside the window.
        if (Date.now() - ctx.lastPrimeFromAllAt < PRIME_FROM_ALL_TTL_MS) {
            return;
        }
        if (!ctx.primeFromAllInFlight) {
            ctx.lastPrimeFromAllAt = Date.now();
            ctx.primeFromAllInFlight = ctx.primeFromAll().finally(() => {
                ctx.primeFromAllInFlight = undefined;
            });
        }
}

export function installVisibilityReconnectExtracted(ctx: MobileProjectsConversationsContext): void {
        if (ctx.visibilityListenerInstalled || typeof document === 'undefined' || typeof window === 'undefined') {
            return;
        }
        ctx.visibilityListenerInstalled = true;
        const reconnect = (): void => {
            if (document.visibilityState !== 'visible') {
                return;
            }
            // Keep an already-open WebSocket alive across tab/window focus switches instead of
            // tearing it down and triggering a full reconnect + resync storm on every alt-tab.
            if (ctx.socket?.readyState === WebSocket.OPEN) {
                return;
            }
            ctx.closeWebSocket();
            ctx.closeSse();
            ctx.clearReconnectTimers();
            ctx.openWebSocket();
        };
        document.addEventListener('visibilitychange', reconnect);
        window.addEventListener('pageshow', reconnect);
        window.addEventListener('online', () => {
            // The network is back: retry now instead of sitting out the backoff. A socket that is open or
            // already connecting is left alone.
            const state = ctx.socket?.readyState;
            if (state === WebSocket.OPEN || state === WebSocket.CONNECTING) {
                return;
            }
            ctx.clearReconnectTimers();
            ctx.wsReconnectAttempt = 0;
            ctx.openWebSocket();
        });
}

export function getConversationsForCwdExtracted(ctx: MobileProjectsConversationsContext, cwd: string): QaapAgentConversationSummaryDTO[] {
        const probe = isQaapWorkHubPerfProbeEnabled()
            ? lookupByCwd(ctx.perfProbeByCwd, cwd) ?? []
            : [];
        return ctx.mergeCwdConversationLists(
            lookupByCwd(ctx.theiaByCwd, cwd) ?? [],
            ctx.threadStore.getSummariesForCwd(cwd),
            probe,
        );
}

export function mergeCwdConversationListsExtracted(ctx: MobileProjectsConversationsContext, ...lists: ReadonlyArray<readonly QaapAgentConversationSummaryDTO[]>): QaapAgentConversationSummaryDTO[] {
        const byId = new Map<string, QaapAgentConversationSummaryDTO>();
        for (const list of lists) {
            for (const summary of list) {
                byId.set(summary.id, summary);
            }
        }
        return sortConversations([...byId.values()]);
}

function canUseSimpleBasenameLookup(project: {
    readonly name: string;
    readonly github?: { readonly owner: string; readonly name: string };
}): boolean {
    const nameKey = project.name.toLowerCase();
    if (!nameKey || nameKey.includes('/') || nameKey.includes('\\')) {
        return false;
    }
    if (!project.github) {
        return true;
    }
    return project.github.name.toLowerCase() === nameKey;
}

export function findConversationsForProjectExtracted(ctx: MobileProjectsConversationsContext, project: {
    readonly name: string;
    readonly github?: { readonly owner: string; readonly name: string };
}): QaapAgentConversationSummaryDTO[] {
    if (canUseSimpleBasenameLookup(project) && typeof ctx.threadStore.listSummariesByCwdBasename === 'function') {
        return ctx.threadStore.listSummariesByCwdBasename(project.name);
    }
    // Conversations of one clone share a cwd string: evaluate the predicate once per distinct cwd in this call.
    const matchByCwd = new Map<string, boolean>();
    const merged = ctx.threadStore.listAllSummaries().filter(summary => {
        let matches = matchByCwd.get(summary.cwd);
        if (matches === undefined) {
            matches = cwdMatchesProject(summary.cwd, project);
            matchByCwd.set(summary.cwd, matches);
        }
        return matches;
    });
    return sortConversations(merged);
}

export async function refreshTheiaChatSessionsForProjectsExtracted(ctx: MobileProjectsConversationsContext, _projects: ReadonlyArray<{
        readonly name: string;
        readonly uri?: URI;
        readonly github?: { readonly owner: string; readonly name: string };
        readonly isCurrent?: boolean;
    }>): Promise<void> {
        // Qaap product: Work Hub uses VPS QAIQ conversations only — do not merge Theia Coder sessions.
        ctx.theiaByCwd.clear();
        ctx.theiaSessionFiles.clear();
}

export async function getTheiaConversationExtracted(ctx: MobileProjectsConversationsContext, id: string): Promise<QaapAgentConversationDTO | undefined> {
        const file = ctx.theiaSessionFiles.get(id);
        if (!file) {
            return undefined;
        }
        const data = await ctx.readJson<TheiaSerializedChatData>(file);
        if (!data) {
            return undefined;
        }
        const summary = ctx.findTheiaSummary(id);
        const cwd = summary?.cwd ?? '';
        return {
            id,
            cwd,
            agentId: data.pinnedAgentId ?? 'chat',
            title: data.title ?? summary?.title ?? 'Chat',
            status: 'idle',
            createdAt: data.saveDate,
            updatedAt: data.saveDate,
            messages: theiaMessagesToConversationMessages(data),
        };
}

export async function findTheiaSerializedConversationBySessionIdExtracted(ctx: MobileProjectsConversationsContext, sessionId: string, cwd?: string): Promise<unknown | undefined> {
        const normalizedCwd = cwd ? normalizeCwd(cwd) : undefined;
        for (const [id, file] of ctx.theiaSessionFiles) {
            const summary = ctx.findTheiaSummary(id);
            if (summary?.sessionId !== sessionId) {
                continue;
            }
            if (normalizedCwd && summary.cwd && normalizeCwd(summary.cwd) !== normalizedCwd) {
                continue;
            }
            return ctx.readJson<unknown>(file);
        }
        return undefined;
}

export function recordSnapshotExtracted(ctx: MobileProjectsConversationsContext, conv: QaapAgentConversationSummaryDTO): void {
        const result = ctx.upsert(conv);
        ctx.emitConversationChange({
            kind: 'updated',
            conversationId: conv.id,
            cwd: conv.cwd,
            changedFields: result.changedFields,
            listOrderChanged: result.listOrderChanged,
        });
}

export function cacheDocumentExtracted(ctx: MobileProjectsConversationsContext, document: QaapAgentConversationDTO): boolean {
        const normalized = backfillConversationTraceEvents(document).conversation;
        const existing = ctx.threadStore.getDocument(normalized.id);
        const isFirstLoad = !existing;
        const merged = mergeConversationTailWithLoadedOlder(existing, normalized);
        ctx.threadStore.setDocument(merged);
        // Protocol v2: the GET's `{epoch, seq}` is this thread's applied cursor (focus replays from it).
        ctx.liveFeed?.noteDocument(merged.id, document.epoch, document.seq);
        if (isFirstLoad) {
            ctx.emitConversationChange({
                kind: 'document_loaded',
                conversationId: merged.id,
                cwd: merged.cwd,
            });
        }
        return isFirstLoad;
}

export function prefetchDocumentExtracted(ctx: MobileProjectsConversationsContext, conversationId: string): void {
        if (!conversationId || conversationId.startsWith('pending-') || conversationId === QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID) {
            return;
        }
        const cached = ctx.threadStore.getDocument(conversationId);
        const summary = ctx.findSummaryById?.(conversationId) ?? ctx.threadStore.findSummaryById?.(conversationId);
        const expected = summary?.messageCount;
        const loadedTotal = cached ? (cached.totalMessageCount ?? cached.messages.length) : 0;
        const cacheLooksComplete = !!cached
            && cached.messages.length > 0
            && !(typeof expected === 'number' && expected > 0 && loadedTotal < expected)
            && !cached.messages.some((message: { id?: string }) => message.id?.endsWith(':summary-preview'));
        if (cacheLooksComplete) {
            return;
        }
        if (ctx.documentPrefetchInFlight.has(conversationId)) {
            return;
        }
        ctx.documentPrefetchInFlight.add(conversationId);
        void getConversation(conversationId, {
            limit: QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
            compact: true,
            trimText: true,
        })
            .then(document => {
                ctx.cacheDocument(document);
            })
            .catch(() => undefined)
            .finally(() => {
                ctx.documentPrefetchInFlight.delete(conversationId);
            });
}

export function prefetchDocumentsExtracted(ctx: MobileProjectsConversationsContext, conversationIds: readonly string[]): void {
        for (const conversationId of conversationIds) {
            ctx.prefetchDocument(conversationId);
        }
}

export function findSummaryByIdExtracted(ctx: MobileProjectsConversationsContext, id: string): QaapAgentConversationSummaryDTO | undefined {
        const fromStore = ctx.threadStore.findSummaryById(id);
        if (fromStore) {
            return fromStore;
        }
        for (const list of ctx.theiaByCwd.values()) {
            const found = list.find(c => c.id === id || c.sessionId === id);
            if (found) {
                return found;
            }
        }
        return undefined;
}

export function removeSnapshotExtracted(ctx: MobileProjectsConversationsContext, conversationId: string, cwd: string, source?: QaapAgentConversationSummaryDTO['source']): void {
        ctx.deletedConversationIds.add(conversationId);
        if (source === 'theia-chat') {
            const map = ctx.theiaByCwd;
            const normalized = normalizeCwd(cwd);
            const list = map.get(normalized);
            if (!list) {
                return;
            }
            const next = list.filter(c => c.id !== conversationId && c.sessionId !== conversationId);
            if (next.length === 0) {
                map.delete(normalized);
            } else {
                map.set(normalized, next);
            }
            ctx.emitConversationChange({ kind: 'deleted', conversationId, cwd });
            return;
        }
        ctx.threadStore.removeSummary(conversationId, cwd);
        ctx.emitConversationChange({ kind: 'deleted', conversationId, cwd });
}

export async function primeFromAllExtracted(ctx: MobileProjectsConversationsContext): Promise<void> {
        try {
            const snapshot = await listAllConversationGroupsSnapshot({
                onRetry: () => {
                    if (ctx.snapshotState !== 'reconnecting') {
                        ctx.snapshotState = 'reconnecting';
                        ctx.emitConversationChange({ kind: 'snapshot' });
                    }
                },
            });
            ctx.applyConversationGroups(snapshot.groups);
            const feed = ensureLiveFeedExtracted(ctx);
            const sseOpenedWithoutCursor = ctx.transport === 'sse'
                && Boolean(ctx.source)
                && !String(ctx.source?.url ?? '').includes('lastEventId=');
            if (snapshot.fromBootPrefetch && sseOpenedWithoutCursor) {
                if (feed?.seedFromSnapshot(snapshot.epoch, snapshot.seq, { resetForReplay: true })) {
                    // The SSE stream opened cold before the prefetched snapshot resolved: reopen
                    // with `?lastEventId=<epoch>:<seq>` so the server replays intervening events.
                    ctx.closeSse();
                    ctx.openSseStream();
                } else {
                    // No cursor available (legacy payload or liveV2 disabled): fetch a fresh network
                    // snapshot now that the SSE stream is already open (boot prefetch is single-use).
                    ctx.lastPrimeFromAllAt = 0;
                    void ctx.primeFromAll();
                }
            } else {
                feed?.seedFromSnapshot(snapshot.epoch, snapshot.seq);
            }
        } catch {
            ctx.lastPrimeFromAllAt = 0;
            if (ctx.snapshotState !== 'ready') {
                ctx.snapshotState = 'error';
                ctx.emitConversationChange({ kind: 'snapshot' });
            }
        }
}

export function applyConversationGroupsExtracted(ctx: MobileProjectsConversationsContext, groups: ReadonlyArray<{ readonly cwd: string; readonly conversations: ReadonlyArray<QaapAgentConversationSummaryDTO> }>,): void {
        ctx.snapshotState = 'ready';
        ctx.threadStore.applySummarySnapshot(groups.map(group => ({
            ...group,
            conversations: group.conversations.filter(conversation => !ctx.deletedConversationIds.has(conversation.id)),
        })));
        ctx.emitConversationChange({ kind: 'snapshot' });
}

export function emitConversationChangeExtracted(ctx: MobileProjectsConversationsContext, event: QaapConversationChangeEvent): void {
        ctx.lastConversationChange = event;
        ctx.onDidChangeDetailEmitter.fire(event);
        ctx.onDidChangeEmitter.fire();
}

export async function cancelConversationLiveExtracted(ctx: MobileProjectsConversationsContext, id: string): Promise<void> {
        // Optimistic: the Stop button shows idle at once; the HTTP cancel (with its retry) settles the server.
        const existing = ctx.findSummaryById(id);
        if (existing?.status === 'streaming') {
            ctx.recordSnapshot({ ...existing, status: 'idle', updatedAt: Date.now() });
        }
        await cancelConversation(id);
}

export function openWebSocketExtracted(ctx: MobileProjectsConversationsContext): void {
        if (typeof WebSocket === 'undefined') {
            ctx.openSseStream();
            void ctx.primeFromAll();
            return;
        }
        if (ctx.socket && (ctx.socket.readyState === WebSocket.OPEN || ctx.socket.readyState === WebSocket.CONNECTING)) {
            return;
        }
        try {
            const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            // Protocol v2 (resume cursor + focus) unless the `qaap.liveV2=0` kill switch selects v1.
            const feed = ensureLiveFeedExtracted(ctx);
            const socket = new WebSocket(`${proto}//${window.location.host}${QAAP_AGENT_CONVERSATION_WS_PATH}${feed ? '?v=2' : ''}`);
            ctx.socket = socket;

            socket.addEventListener('open', () => {
                ctx.wsReconnectAttempt = 0;
                ctx.transport = 'ws';
                ctx.closeSse();
                ctx.markStreamingTransports('ws');
                // Queue `hello` / `focus(sinceSeq)` before firing reconnect listeners so listeners
                // observe the live v2 transport and avoid redundant full-thread HTTP refetches.
                feed?.onSocketOpen();
                if (ctx.transportWasDisconnected) {
                    ctx.transportWasDisconnected = false;
                    ctx.onDidReconnectTransportEmitter.fire();
                }
                // The server primes an equivalent `snapshot` on connect — only fall back to the
                // HTTP /all prime if that snapshot never arrives (saves ~340KB per (re)connect).
                ctx.wsSnapshotFallbackHandle = window.setTimeout(() => {
                    ctx.wsSnapshotFallbackHandle = undefined;
                    ctx.schedulePrimeFromAll();
                }, 4000);
            });

            socket.addEventListener('message', ev => {
                try {
                    routeLiveFrameExtracted(ctx, JSON.parse(String(ev.data)) as QaapLiveFeedFrame);
                } catch {
                    /* drop malformed payload */
                }
            });

            socket.addEventListener('close', () => {
                if (ctx.socket && ctx.socket !== socket) {
                    // Closed on purpose and already replaced: its late `close` must not orphan the new socket.
                    ctx.transportWasDisconnected = true;
                    return;
                }
                ctx.socket = undefined;
                if (ctx.wsSnapshotFallbackHandle !== undefined) {
                    window.clearTimeout(ctx.wsSnapshotFallbackHandle);
                    ctx.wsSnapshotFallbackHandle = undefined;
                }
                ctx.transportWasDisconnected = true;
                if (ctx.transport === 'ws') {
                    ctx.transport = 'none';
                }
                ctx.lastPrimeFromAllAt = 0;
                if (ctx.snapshotState !== 'reconnecting') {
                    ctx.snapshotState = 'reconnecting';
                    ctx.emitConversationChange({ kind: 'snapshot' });
                }
                ctx.openSseStream();
                ctx.scheduleWebSocketReconnect();
            });

            socket.addEventListener('error', () => socket.close());
        } catch {
            ctx.openSseStream();
            void ctx.primeFromAll();
        }
}

export function openSseStreamExtracted(ctx: MobileProjectsConversationsContext): void {
        if (ctx.transport === 'ws' || typeof EventSource === 'undefined' || ctx.source) {
            return;
        }
        try {
            const source = new EventSource(`${STREAM_URL}${ensureLiveFeedExtracted(ctx)?.sseResumeQuery() ?? ''}`);
            ctx.source = source;
            ctx.transport = 'sse';
            ctx.markStreamingTransports('sse');
            source.addEventListener('created', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('updated', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('message', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('message_delta', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('deleted', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('pending-queued', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('pending-drained', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('goal_loop', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('secret_pending', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('remote_live', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            source.addEventListener('resync', ev => ctx.dispatchSseEvent(ev as MessageEvent));
            // The reconnect backoff resets only once the stream proves healthy (a heartbeat or a
            // delivered event), not on `open`: a proxy/backend that accepts and then drops the
            // stream used to reset the counter every time, reconnecting every ~1 s in a loop.
            source.addEventListener('heartbeat', () => {
                ctx.sseReconnectAttempt = 0;
                ctx.onDidReceiveTransportActivityEmitter.fire();
            });
            source.addEventListener('open', () => {
                if (ctx.transportWasDisconnected) {
                    ctx.transportWasDisconnected = false;
                    ctx.onDidReconnectTransportEmitter.fire();
                }
                // Protocol v2 SSE opens with `?lastEventId=<epoch>:<seq>`: the server replays missed
                // events or sends `resync`, so skip an unconditional `GET /all` when a cursor exists.
                if (ensureLiveFeedExtracted(ctx)?.epoch === undefined) {
                    ctx.schedulePrimeFromAll();
                } else if (ctx.snapshotState !== 'ready') {
                    ctx.snapshotState = 'ready';
                    ctx.emitConversationChange({ kind: 'snapshot' });
                }
            });
            source.addEventListener('error', () => {
                if (ctx.source !== source || ctx.transport === 'ws') {
                    return;
                }
                ctx.transportWasDisconnected = true;
                ctx.scheduleSseReconnect();
            });
        } catch {
            ctx.scheduleSseReconnect();
        }
}

export function dispatchSseEventExtracted(ctx: MobileProjectsConversationsContext, ev: MessageEvent): void {
        // A delivered event proves the stream is live: only now may the reconnect backoff reset.
        ctx.sseReconnectAttempt = 0;
        try {
            routeLiveFrameExtracted(ctx, JSON.parse(ev.data) as QaapLiveFeedFrame, ev.lastEventId, true);
        } catch {
            /* drop malformed payload */
        }
}

interface TheiaSerializedChatData {
    readonly title?: string;
    readonly pinnedAgentId?: string;
    readonly saveDate: number;
    readonly model: {
        readonly requests?: ReadonlyArray<{ readonly id: string; readonly text?: string }>;
        readonly responses?: ReadonlyArray<TheiaSerializedChatResponse>;
    };
}

interface TheiaSerializedChatResponse {
    readonly requestId: string;
    readonly content?: ReadonlyArray<TheiaSerializedChatResponsePart>;
}

interface TheiaSerializedChatResponsePart {
    readonly kind: string;
    readonly fallbackMessage?: string;
    readonly data?: { readonly content?: string; readonly code?: string };
}

function theiaMessagesToConversationMessages(data: TheiaSerializedChatData): QaapAgentMessageDTO[] {
    const responsesByRequestId = new Map((data.model.responses ?? []).map(response => [response.requestId, response]));
    const messages: QaapAgentMessageDTO[] = [];
    let offset = 0;
    for (const request of data.model.requests ?? []) {
        const userText = request.text ? normalizeAgentMessageContentForDisplay(request.text).trim() : '';
        if (userText) {
            messages.push({
                id: `${request.id}:user`,
                role: 'user',
                content: userText,
                createdAt: data.saveDate + offset++,
            });
        }
        const responseText = normalizeAgentMessageContentForDisplay(responseToText(responsesByRequestId.get(request.id))).trim();
        if (responseText) {
            messages.push({
                id: `${request.id}:agent`,
                role: 'agent',
                content: responseText,
                createdAt: data.saveDate + offset++,
            });
        }
    }
    return messages;
}

function responseToText(response: TheiaSerializedChatResponse | undefined): string {
    if (!response?.content) {
        return '';
    }
    return response.content
        .map(part => part.data?.content ?? part.data?.code ?? part.fallbackMessage ?? '')
        .filter(Boolean)
        .join('\n\n');
}
