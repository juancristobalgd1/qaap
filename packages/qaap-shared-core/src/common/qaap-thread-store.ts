// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import {
    preferQaapConversationSummary,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageDTO,
} from './qaap-agent-conversation-client';
import { applyAgentMessageWireDelta } from './qaap-agent-message-wire-delta';
import { advanceQaapLiveDocumentSeq } from './qaap-live-feed-cursor';
import { qaapCloneRootIdentity } from './qaap-project-clone-identity';
import { QaapDerivedMap } from './qaap-derived-map';
import type { QaapAgentMessageWireDelta } from './qaap-agent-message-wire-delta';
import {
    computeSummaryChangedFields,
    streamingSortOrderMayChange,
    type QaapConversationSummaryField,
} from './qaap-conversation-change';
import type { QaapAgUiTraceReducerState } from './qaap-ag-ui-transcript-adapter';
import { applyConversationMessageDelta } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-sse-delta';
import { applyQaapRemoteLiveStatus } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';

function normalizeCwd(cwd: string): string {
    let normalized = cwd.replace(/\\/g, '/');
    while (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return normalized;
}

export interface QaapThreadStoreUpsertResult {
    readonly previous: QaapAgentConversationSummaryDTO | undefined;
    readonly next: QaapAgentConversationSummaryDTO;
    readonly changedFields: readonly QaapConversationSummaryField[];
    readonly listOrderChanged: boolean;
}

export interface QaapThreadStoreSnapshot {
    readonly summariesById: ReadonlyMap<string, QaapAgentConversationSummaryDTO>;
    readonly document: QaapAgentConversationDTO | undefined;
}

/** Views derived from all the summaries; owned by `summariesById`, which drops them on every write. */
export interface QaapThreadSummaryIndex {
    readonly sorted: readonly QaapAgentConversationSummaryDTO[];
    /** Normalized source repo cwd → its worktree conversations, newest first. */
    readonly bySourceCwd: ReadonlyMap<string, readonly QaapAgentConversationSummaryDTO[]>;
    /** `parentConversationId` → the delegated helpers that run in a task worktree. */
    readonly helpersByParentId: ReadonlyMap<string, readonly QaapAgentConversationSummaryDTO[]>;
    /** Conversation id → its position in `sorted`. */
    readonly rankById: ReadonlyMap<string, number>;
}

export interface QaapThreadSubscribeOptions {
    /**
     * Whether this thread subscription pins the conversation's full document in cache,
     * exempting it from `DOCUMENT_CACHE_LIMIT` eviction. Defaults to `true` for active
     * document/transcript viewers; pass `false` for summary-only listeners (e.g. sidebar rows).
     */
    readonly pinDocument?: boolean;
    /**
     * Whether to invoke `listener` synchronously with the initial selector value upon subscribing.
     * Defaults to `true` for backward compatibility; pass `false` to seed `lastValue` without
     * firing an immediate initial callback.
     */
    readonly emitInitial?: boolean;
}

type QaapThreadSelector<T> = (snapshot: QaapThreadStoreSnapshot) => T;

interface QaapThreadSubscriber<T> {
    readonly selector: QaapThreadSelector<T>;
    readonly listener: (value: T, previous: T) => void;
    readonly pinDocument: boolean;
    lastValue: T | undefined;
    initialized: boolean;
}

/**
 * Per-thread state for Work Hub and transcript surfaces.
 * Summaries are always resident; full documents and live reducers are lazy/ephemeral.
 */
export class QaapThreadStore {
    protected readonly summariesById = new QaapDerivedMap<string, QaapAgentConversationSummaryDTO, QaapThreadSummaryIndex>(buildSummaryIndex);
    protected readonly idsByCwd = new Map<string, string[]>();
    /** `github:owner/repo` → the clone-root cwds with conversations; rebuilt lazily when a cwd appears or goes. */
    protected cwdsByCloneIdentity: Map<string, string[]> | undefined;
    protected readonly documents = new Map<string, QaapAgentConversationDTO>();
    protected readonly liveReducers = new Map<string, QaapAgUiTraceReducerState>();
    protected readonly globalSubscribers = new Set<QaapThreadSubscriber<unknown>>();
    protected readonly threadSubscribers = new Map<string, Set<QaapThreadSubscriber<unknown>>>();

    /** Replace all VPS summaries (HTTP/WS snapshot). */
    applySummarySnapshot(
        groups: ReadonlyArray<{ readonly cwd: string; readonly conversations: ReadonlyArray<QaapAgentConversationSummaryDTO> }>,
    ): void {
        this.summariesById.clear();
        this.idsByCwd.clear();
        this.cwdsByCloneIdentity = undefined;
        for (const group of groups) {
            const cwd = normalizeCwd(group.cwd);
            const sorted = sortConversationSummaries([...group.conversations]);
            this.idsByCwd.set(cwd, sorted.map(summary => summary.id));
            for (const summary of sorted) {
                this.summariesById.set(summary.id, summary);
            }
        }
    }

    upsertSummary(incoming: QaapAgentConversationSummaryDTO): QaapThreadStoreUpsertResult {
        // A task running on a linked computer shows as streaming while its live state says so (see applyQaapRemoteLiveStatus).
        const summary = applyQaapRemoteLiveStatus(incoming);
        const previous = this.summariesById.get(summary.id);
        // WebSocket and HTTP terminal updates can share a millisecond with the last streaming
        // delta. Keep the server's terminal state instead of leaving this store (and the Work Hub)
        // permanently on "Processing".
        const preferred = previous ? preferQaapConversationSummary(previous, summary) : summary;
        // Only server summaries carry the linked worktree source (read from disk); one rebuilt on the client from a
        // full conversation keeps the one already known for the same cwd.
        const next = previous?.linkedWorktreeSourceCwd && !preferred.linkedWorktreeSourceCwd
            && normalizeCwd(previous.cwd) === normalizeCwd(preferred.cwd)
            ? { ...preferred, linkedWorktreeSourceCwd: previous.linkedWorktreeSourceCwd }
            : preferred;
        const cwd = normalizeCwd(next.cwd);
        const listOrderChanged = streamingSortOrderMayChange(previous, next);
        if (!this.idsByCwd.has(cwd)) {
            this.cwdsByCloneIdentity = undefined;
        }
        const ids = [...(this.idsByCwd.get(cwd) ?? [])];
        const index = ids.indexOf(summary.id);
        if (index >= 0) {
            ids.splice(index, 1);
        }
        ids.unshift(summary.id);
        const sorted = sortConversationSummaries(ids.map(id => {
            if (id === summary.id) {
                return next;
            }
            return this.summariesById.get(id)!;
        }).filter((entry): entry is QaapAgentConversationSummaryDTO => !!entry));
        this.idsByCwd.set(cwd, sorted.map(entry => entry.id));
        for (const entry of sorted) {
            this.summariesById.set(entry.id, entry);
        }
        // Sync status/updatedAt to cached document so non-active conversations
        // don't show stale streaming/idle state when the user returns.
        this.syncDocumentStatusFromSummary(next.id, next);
        this.notifyThread(summary.id);
        return {
            previous,
            next,
            changedFields: computeSummaryChangedFields(previous, next),
            listOrderChanged,
        };
    }

    /**
     * Patch a cached document's status/updatedAt from a fresh summary.
     * Keeps non-active conversation documents from going stale while the user
     * is viewing another conversation (e.g. streaming → idle transition).
     */
    syncDocumentStatusFromSummary(
        conversationId: string,
        summary: QaapAgentConversationSummaryDTO,
    ): void {
        const document = this.documents.get(conversationId);
        if (!document) {
            return;
        }
        if (document.status === summary.status
            && document.updatedAt >= summary.updatedAt
            && JSON.stringify(document.contextCompaction) === JSON.stringify(summary.contextCompaction)
            && JSON.stringify(document.turnPhase) === JSON.stringify(summary.turnPhase)
            && document.discardCheckpointId === summary.discardCheckpointId
            && document.promptSuggestion?.taskId === summary.promptSuggestion?.taskId
            && document.promptSuggestion?.text === summary.promptSuggestion?.text) {
            return;
        }
        this.documents.set(conversationId, {
            ...document,
            status: summary.status,
            updatedAt: Math.max(document.updatedAt, summary.updatedAt),
            contextCompaction: summary.contextCompaction,
            turnPhase: summary.turnPhase,
            discardCheckpointId: summary.discardCheckpointId,
            promptSuggestion: summary.promptSuggestion,
        });
    }

    /**
     * Append a live `message` event to a cached document if it exists.
     * Keeps non-active conversation documents fresh with new messages so the
     * transcript hydrates instantly when the user switches back — no flicker,
     * no empty screen, no stale data while the backend refetch completes.
     *
     * `seq` (live protocol v2) stamps the document with the sequence number it is now current
     * through, so a patched copy still reports an accurate cursor (see `advanceQaapLiveDocumentSeq`).
     */
    appendLiveMessage(
        conversationId: string,
        message: QaapAgentMessageDTO,
        seq?: number,
        prevSeq?: number,
    ): void {
        const document = this.documents.get(conversationId);
        if (!document) {
            return;
        }
        const nextSeq = advanceQaapLiveDocumentSeq(document.seq, seq, prevSeq);
        const applied = applyConversationMessageDelta(document, message);
        if (applied === document) {
            this.stampDocumentSeq(document, nextSeq);
            return;
        }
        const addedCount = Math.max(0, applied.messages.length - document.messages.length);
        const totalMessageCount = document.totalMessageCount !== undefined
            ? document.totalMessageCount + addedCount
            : undefined;
        const next: QaapAgentConversationDTO = {
            ...applied,
            ...(nextSeq === undefined ? {} : { seq: nextSeq }),
            ...(totalMessageCount !== undefined ? { totalMessageCount } : {}),
        };
        this.documents.set(conversationId, next);
        this.notifyThread(conversationId);
    }

    removeSummary(conversationId: string, cwd: string): QaapAgentConversationSummaryDTO | undefined {
        const normalized = normalizeCwd(cwd);
        const removed = this.summariesById.get(conversationId);
        if (!removed) {
            return undefined;
        }
        this.summariesById.delete(conversationId);
        const ids = (this.idsByCwd.get(normalized) ?? []).filter(id => id !== conversationId);
        if (ids.length === 0) {
            this.idsByCwd.delete(normalized);
            this.cwdsByCloneIdentity = undefined;
        } else {
            this.idsByCwd.set(normalized, ids);
        }
        this.documents.delete(conversationId);
        this.liveReducers.delete(conversationId);
        this.threadSubscribers.delete(conversationId);
        return removed;
    }

    getSummary(id: string): QaapAgentConversationSummaryDTO | undefined {
        return this.summariesById.get(id);
    }

    findSummaryById(id: string): QaapAgentConversationSummaryDTO | undefined {
        return this.summariesById.get(id);
    }

    getSummariesForCwd(cwd: string): QaapAgentConversationSummaryDTO[] {
        const ids = this.idsByCwd.get(normalizeCwd(cwd)) ?? [];
        return ids
            .map(id => this.summariesById.get(id))
            .filter((summary): summary is QaapAgentConversationSummaryDTO => !!summary);
    }

    /**
     * Parallel-run variants live in a tmpdir worktree but carry {@link parallelBaseCwd}
     * pointing at the originating repo; conversations in a linked worktree the IDE made carry
     * `linkedWorktreeSourceCwd` instead. Both belong to the source repo's card.
     */
    getVariantsForBaseCwd(baseCwd: string): QaapAgentConversationSummaryDTO[] {
        return [...this.summariesById.derived.bySourceCwd.get(normalizeCwd(baseCwd)) ?? []];
    }

    /**
     * Worktree helpers delegated (at any depth) by `conversations` and not already among them. Listed in the order a
     * repeated pass over {@link listAllSummaries} finds them: a helper is found in its parent's pass when it sorts after
     * that parent, in the next one otherwise. Ties in the card's own ordering keep this order.
     */
    listDelegatedHelpersOf(conversations: readonly QaapAgentConversationSummaryDTO[]): QaapAgentConversationSummaryDTO[] {
        const { helpersByParentId, rankById } = this.summariesById.derived;
        if (helpersByParentId.size === 0) {
            return [];
        }
        const seen = new Set(conversations.map(summary => summary.id));
        const found: { readonly summary: QaapAgentConversationSummaryDTO; readonly pass: number; readonly rank: number }[] = [];
        const queue = [...seen].map(id => ({ id, pass: 1, rank: -1 }));
        for (let head = 0; head < queue.length; head++) {
            const parent = queue[head];
            for (const summary of helpersByParentId.get(parent.id) ?? []) {
                if (!seen.has(summary.id)) {
                    seen.add(summary.id);
                    const rank = rankById.get(summary.id)!;
                    const pass = rank > parent.rank ? parent.pass : parent.pass + 1;
                    found.push({ summary, pass, rank });
                    queue.push({ id: summary.id, pass, rank });
                }
            }
        }
        return found.sort((a, b) => a.pass - b.pass || a.rank - b.rank).map(entry => entry.summary);
    }

    /**
     * The cwds with conversations that are the root of the clone `identity` (`github:owner/repo`, see
     * `qaapCloneRootIdentity`). Indexed once per change of the cwd set, so a card lookup costs one map
     * read instead of a parse of every cwd.
     */
    listCwdsForCloneIdentity(identity: string): readonly string[] {
        if (!this.cwdsByCloneIdentity) {
            const index = new Map<string, string[]>();
            for (const cwd of this.idsByCwd.keys()) {
                const cwdIdentity = qaapCloneRootIdentity(cwd);
                if (cwdIdentity) {
                    index.set(cwdIdentity, [...(index.get(cwdIdentity) ?? []), cwd]);
                }
            }
            this.cwdsByCloneIdentity = index;
        }
        return this.cwdsByCloneIdentity.get(identity) ?? [];
    }

    /** A copy: callers may sort or splice it. */
    listAllSummaries(): QaapAgentConversationSummaryDTO[] {
        return [...this.summariesById.derived.sorted];
    }

    listStreamingSummaries(): QaapAgentConversationSummaryDTO[] {
        return this.listAllSummaries().filter(summary => summary.status === 'streaming');
    }

    /** Cap on cached full documents; summaries stay resident, documents refetch on reopen. */
    protected static readonly DOCUMENT_CACHE_LIMIT = 16;

    setDocument(document: QaapAgentConversationDTO): void {
        if (this.documents.has(document.id)) {
            this.documents.delete(document.id);
        }
        this.documents.set(document.id, document);
        this.evictDocumentsIfOverCap();
        this.notifyThread(document.id);
    }

    /**
     * Evict least-recently-inserted cached documents once past the cap so a long session across
     * many conversations doesn't grow client memory without bound. Only documents with at least one
     * document-pinning thread subscriber (`pinDocument !== false`, e.g. the open transcript) are
     * kept; summary-only subscribers never block eviction, and an evicted document refetches on reopen.
     */
    protected evictDocumentsIfOverCap(): void {
        if (this.documents.size <= QaapThreadStore.DOCUMENT_CACHE_LIMIT) {
            return;
        }
        for (const id of this.documents.keys()) {
            if (this.documents.size <= QaapThreadStore.DOCUMENT_CACHE_LIMIT) {
                break;
            }
            if (this.hasPinnedDocumentSubscriber(id)) {
                continue;
            }
            this.documents.delete(id);
            this.liveReducers.delete(id);
        }
    }

    protected hasPinnedDocumentSubscriber(conversationId: string): boolean {
        const bucket = this.threadSubscribers.get(conversationId);
        if (!bucket || bucket.size === 0) {
            return false;
        }
        for (const subscriber of bucket) {
            if (subscriber.pinDocument) {
                return true;
            }
        }
        return false;
    }

    getDocument(id: string): QaapAgentConversationDTO | undefined {
        return this.documents.get(id);
    }

    /**
     * AG-UI MessagesSnapshot-style catch-up: apply wire deltas onto a cached document
     * without an HTTP round-trip after transport reconnect.
     */
    applyWireDelta(
        conversationId: string,
        _messageId: string,
        delta: QaapAgentMessageWireDelta,
        seq?: number,
        prevSeq?: number,
    ): QaapAgentConversationDTO | undefined {
        const document = this.documents.get(conversationId);
        if (!document) {
            return undefined;
        }
        const nextSeq = advanceQaapLiveDocumentSeq(document.seq, seq, prevSeq);
        if (delta.kind === 'message_start') {
            const applied = applyConversationMessageDelta(document, delta.message);
            if (applied === document) {
                return this.stampDocumentSeq(document, nextSeq);
            }
            const next = nextSeq === undefined ? applied : { ...applied, seq: nextSeq };
            this.documents.set(conversationId, next);
            this.notifyThread(conversationId);
            return next;
        }
        const patchedMessage = applyAgentMessageWireDelta(document, delta);
        if (!patchedMessage) {
            return undefined;
        }
        const hasMessage = document.messages.some(message => message.id === patchedMessage.id);
        const messages = hasMessage
            ? document.messages.map(message => message.id === patchedMessage.id ? patchedMessage : message)
            : [...document.messages, patchedMessage];
        const next: QaapAgentConversationDTO = {
            // `updatedAt` stays the server's: stamped with the browser clock, the turn's final `idle` looks older and is dropped.
            ...document,
            messages,
            ...(nextSeq === undefined ? {} : { seq: nextSeq }),
        };
        this.documents.set(conversationId, next);
        this.notifyThread(conversationId);
        return next;
    }

    /** Records that a frame which changed nothing was applied too, without notifying anyone. */
    protected stampDocumentSeq(document: QaapAgentConversationDTO, seq: number | undefined): QaapAgentConversationDTO {
        if (seq === document.seq) {
            return document;
        }
        const next: QaapAgentConversationDTO = { ...document, seq };
        this.documents.set(document.id, next);
        return next;
    }

    getLiveReducer(conversationId: string): QaapAgUiTraceReducerState | undefined {
        return this.liveReducers.get(conversationId);
    }

    clearThread(conversationId: string): void {
        this.documents.delete(conversationId);
        this.liveReducers.delete(conversationId);
        this.threadSubscribers.delete(conversationId);
    }

    subscribe<T>(
        listener: (value: T, previous: T) => void,
        selector: QaapThreadSelector<T>,
        conversationId?: string,
        options?: QaapThreadSubscribeOptions,
    ): Disposable {
        const subscriber: QaapThreadSubscriber<T> = {
            selector,
            listener,
            pinDocument: options?.pinDocument ?? true,
            lastValue: undefined,
            initialized: false,
        };
        const bucket = conversationId
            ? this.threadSubscribers.get(conversationId) ?? new Set<QaapThreadSubscriber<unknown>>()
            : this.globalSubscribers;
        if (conversationId && !this.threadSubscribers.has(conversationId)) {
            this.threadSubscribers.set(conversationId, bucket);
        }
        bucket.add(subscriber as QaapThreadSubscriber<unknown>);
        if (options?.emitInitial === false) {
            subscriber.lastValue = subscriber.selector(this.buildSnapshot(conversationId));
            subscriber.initialized = true;
        } else {
            this.dispatchSubscriber(subscriber, conversationId);
        }
        return Disposable.create(() => {
            bucket.delete(subscriber as QaapThreadSubscriber<unknown>);
            if (conversationId && bucket.size === 0 && this.threadSubscribers.get(conversationId) === bucket) {
                this.threadSubscribers.delete(conversationId);
            }
            if (conversationId && subscriber.pinDocument && !this.hasPinnedDocumentSubscriber(conversationId)) {
                this.evictDocumentsIfOverCap();
            }
        });
    }

    protected dispatchSubscriber<T>(subscriber: QaapThreadSubscriber<T>, conversationId?: string): void {
        const snapshot = this.buildSnapshot(conversationId);
        const nextValue = subscriber.selector(snapshot);
        if (subscriber.initialized && Object.is(subscriber.lastValue, nextValue)) {
            return;
        }
        const previous = subscriber.lastValue as T;
        subscriber.lastValue = nextValue;
        subscriber.initialized = true;
        subscriber.listener(nextValue, previous);
    }

    protected notifyThread(conversationId: string): void {
        for (const subscriber of this.globalSubscribers) {
            this.dispatchSubscriber(subscriber, conversationId);
        }
        const threadBucket = this.threadSubscribers.get(conversationId);
        if (threadBucket) {
            for (const subscriber of threadBucket) {
                this.dispatchSubscriber(subscriber, conversationId);
            }
        }
    }

    protected buildSnapshot(conversationId?: string): QaapThreadStoreSnapshot {
        return {
            summariesById: this.summariesById,
            document: conversationId ? this.documents.get(conversationId) : undefined,
        };
    }
}

function buildSummaryIndex(summariesById: ReadonlyMap<string, QaapAgentConversationSummaryDTO>): QaapThreadSummaryIndex {
    const sorted = sortConversationSummaries([...summariesById.values()]);
    const rankById = new Map<string, number>();
    const helpersByParentId = new Map<string, QaapAgentConversationSummaryDTO[]>();
    sorted.forEach((summary, rank) => {
        rankById.set(summary.id, rank);
        if (summary.parallelBaseCwd && summary.parentConversationId) {
            appendToBucket(helpersByParentId, summary.parentConversationId, summary);
        }
    });
    // From the map, not from `sorted`: equal sort keys keep the map's insertion order.
    const bySourceCwd = new Map<string, QaapAgentConversationSummaryDTO[]>();
    for (const summary of summariesById.values()) {
        const source = summary.parallelBaseCwd ?? summary.linkedWorktreeSourceCwd;
        if (source) {
            appendToBucket(bySourceCwd, normalizeCwd(source), summary);
        }
    }
    for (const [cwd, variants] of bySourceCwd) {
        bySourceCwd.set(cwd, sortConversationSummaries(variants));
    }
    return { sorted, bySourceCwd, helpersByParentId, rankById };
}

function appendToBucket<T>(buckets: Map<string, T[]>, key: string, value: T): void {
    const bucket = buckets.get(key);
    if (bucket) {
        bucket.push(value);
    } else {
        buckets.set(key, [value]);
    }
}

export function sortConversationSummaries(
    list: readonly QaapAgentConversationSummaryDTO[],
): QaapAgentConversationSummaryDTO[] {
    return [...list].sort((a, b) => {
        const aStreaming = a.status === 'streaming' ? 1 : 0;
        const bStreaming = b.status === 'streaming' ? 1 : 0;
        if (aStreaming !== bStreaming) {
            return bStreaming - aStreaming;
        }
        return b.updatedAt - a.updatedAt;
    });
}

