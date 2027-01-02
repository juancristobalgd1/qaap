// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    toConversationSummary,
    type QaapAgentConversation,
    type QaapAgentConversationSummary,
} from '../common/qaap-agent-conversation';

/** Default cap on full conversation documents kept hot in server RAM when cold storage is attached. */
export const QAAP_CONVERSATION_HOT_CACHE_DEFAULT_MAX = 48;

export interface QaapConversationColdStorageOptions {
    /** Loads one evicted conversation from persistent storage by id. */
    readonly loadRow: (id: string) => QaapAgentConversation | undefined;
    /** Maximum number of full conversations kept hot in RAM (pinned rows may temporarily exceed it). */
    readonly maxHotEntries?: number;
    /** Returns true when a hot row must not be evicted (e.g., active streaming task or goal loop). */
    readonly isPinned?: (id: string, conversation: QaapAgentConversation) => boolean;
    /** Returns true when the row last loaded by `loadRow` still has a `delta:<id>` sidecar to compact (its value is not on disk). */
    readonly hasPendingDelta?: (id: string) => boolean;
}

/** Pending SQLite writes: current dirty values to upsert and ids to delete. */
export interface QaapConversationPendingWrites {
    readonly upserts: ReadonlyArray<readonly [id: string, conversation: QaapAgentConversation]>;
    readonly deletes: readonly string[];
}

/**
 * Metadata of a conversation without its transcript and other large text fields: `messages`, `checkpoints`,
 * `contextCompaction`, `contextPreamble` and `pendingUserMessages`. Periodic sweeps read heads so that cold rows are
 * never hydrated from SQLite just to check a status, an owner or a family.
 *
 * Heads are read-only snapshots: call `get(id)` before changing anything.
 */
export type QaapAgentConversationHead = Omit<QaapAgentConversation,
    'messages' | 'checkpoints' | 'contextCompaction' | 'contextPreamble' | 'pendingUserMessages'>;

/** Copies the metadata of a conversation so that the heavy fields are no longer referenced by the copy. */
function toConversationHead(conversation: QaapAgentConversation): QaapAgentConversationHead {
    const { messages, checkpoints, contextCompaction, contextPreamble, pendingUserMessages, ...head } = conversation;
    return head;
}

/** The task each user message of a conversation ran, oldest first; `undefined` for a message that ran none. */
export type QaapUserMessageTaskIds = ReadonlyArray<string | undefined>;

function toUserMessageTaskIds(conversation: QaapAgentConversation): QaapUserMessageTaskIds {
    return conversation.messages.filter(message => message.role === 'user').map(message => message.taskId);
}

/**
 * Tracked `Map` of live conversations for row-per-conversation SQLite persistence.
 *
 * Maintains the structural invariants:
 * - `dirtyIds ∩ deletedIds = ∅`
 * - `dirtyIds ⊆ keys(this)`, `readIds ⊆ keys(this)`, `keys(persistedHashes) ⊆ keys(this)`
 * - `acknowledge` only clears a dirty entry when its current object reference still matches the
 *   acknowledged snapshot, preventing lost updates under interleaved mutations.
 *
 * When cold storage is attached via {@link attachColdStorage}, clean non-pinned conversations
 * beyond the hot LRU cap are evicted from RAM while their lightweight {@link QaapAgentConversationSummary}
 * remains resident. {@link get} / {@link getReadOnly} transparently re-hydrate evicted rows on demand.
 *
 * `load` inserts without tracking and is meant for restoring rows that are already persisted.
 */
export class QaapTrackedConversationMap extends Map<string, QaapAgentConversation> {

    protected readonly dirtyIds = new Set<string>();
    protected readonly deletedIds = new Set<string>();
    protected readonly readIds = new Set<string>();
    protected readonly persistedHashes = new Map<string, string>();
    /**
     * Exact hot conversation snapshot matching `conv:<id>` on disk, used as the diff base for
     * active-turn sidecar deltas (`delta:<id>`). Strictly bounded to hot entries (`markCold`,
     * `delete`, and `clear` remove entries immediately so this map never defeats LRU eviction).
     */
    protected readonly persistedBases = new Map<string, QaapAgentConversation>();
    protected readonly allIds = new Set<string>();
    protected readonly coldIds = new Set<string>();
    protected readonly summariesById = new Map<string, QaapAgentConversationSummary>();
    protected readonly ownerById = new Map<string, string | undefined>();
    protected readonly headsById = new Map<string, QaapAgentConversationHead>();
    /** Task ids of the cold rows, kept for as long as their head is. */
    protected readonly coldTaskIds = new WeakMap<QaapAgentConversationHead, QaapUserMessageTaskIds>();
    protected coldStorage: QaapConversationColdStorageOptions | undefined;
    protected maxHotEntries = QAAP_CONVERSATION_HOT_CACHE_DEFAULT_MAX;

    /**
     * Enables LRU eviction of clean, non-pinned conversations to persistent cold storage.
     * Call after startup restore completes and the SQLite v2 namespace is ready.
     */
    attachColdStorage(options: QaapConversationColdStorageOptions): void {
        this.coldStorage = options;
        this.maxHotEntries = Math.max(1, options.maxHotEntries ?? QAAP_CONVERSATION_HOT_CACHE_DEFAULT_MAX);
        // Ensure summaries are populated for every currently resident entry before evicting.
        for (const [id, conv] of super.entries()) {
            this.allIds.add(id);
            if (!this.summariesById.has(id)) {
                this.summariesById.set(id, toConversationSummary(conv));
            }
            this.ownerById.set(id, conv.ownerLogin);
        }
        this.evictColdIfOverCap();
    }

    /** Detaches cold storage (for tests or shutdown). */
    detachColdStorage(): void {
        this.coldStorage = undefined;
    }

    /** Number of conversations currently hydrated in RAM. */
    get hotSize(): number {
        return super.size;
    }

    /** Number of conversations currently evicted to cold storage (summary resident only). */
    get coldSize(): number {
        return this.coldIds.size;
    }

    /** Number of hot entries currently retaining a persisted base reference (always `<= hotSize`). */
    get persistedBaseSize(): number {
        return this.persistedBases.size;
    }

    override get size(): number {
        return this.coldIds.size === 0 ? super.size : this.allIds.size;
    }

    override has(id: string): boolean {
        return super.has(id) || this.coldIds.has(id);
    }

    override get(id: string): QaapAgentConversation | undefined {
        const conversation = this.hydrateIfCold(id);
        if (conversation !== undefined) {
            this.readIds.add(id);
        }
        return conversation;
    }

    /**
     * Returns the conversation for a read-only consumer (such as HTTP GET serialization) without
     * marking it as potentially mutated in place, avoiding unnecessary SHA-1 re-hashing on persist.
     */
    getReadOnly(id: string): QaapAgentConversation | undefined {
        return this.hydrateIfCold(id);
    }

    /**
     * Reads without recording `id` in `readIds` and without hydrating evicted cold rows
     * (for persistence internals).
     */
    peek(id: string): QaapAgentConversation | undefined {
        return super.get(id);
    }

    /** Returns the resident summary without hydrating a cold conversation from disk. */
    getSummary(id: string): QaapAgentConversationSummary | undefined {
        const hot = super.get(id);
        if (hot !== undefined) {
            const summary = toConversationSummary(hot);
            this.summariesById.set(id, summary);
            return summary;
        }
        return this.summariesById.get(id);
    }

    /** Returns ownerLogin for any conversation (hot or cold) without hydrating it from disk. */
    getOwnerLogin(id: string): string | undefined {
        const hot = super.get(id);
        return hot !== undefined ? hot.ownerLogin : this.ownerById.get(id);
    }

    /**
     * Lists summaries of every conversation (hot and cold) without hydrating cold rows from disk.
     */
    listSummaries(): QaapAgentConversationSummary[] {
        if (this.coldIds.size === 0) {
            const result: QaapAgentConversationSummary[] = [];
            for (const [id, conv] of super.entries()) {
                const summary = toConversationSummary(conv);
                this.summariesById.set(id, summary);
                result.push(summary);
            }
            return result;
        }
        const result: QaapAgentConversationSummary[] = [];
        for (const id of this.allIds) {
            const summary = this.getSummary(id);
            if (summary !== undefined) {
                result.push(summary);
            }
        }
        return result;
    }

    /**
     * Metadata of every conversation (hot and cold) without hydrating cold rows from disk. Hot rows yield the resident
     * conversation itself; cold rows yield the head captured when they were evicted. Never calls `loadRow`, never
     * changes LRU order, never records a read and never evicts.
     *
     * Treat the yielded values as read-only and call {@link get} before changing anything.
     */
    *heads(): IterableIterator<QaapAgentConversationHead> {
        if (this.coldIds.size === 0) {
            // A snapshot: get() on a hot row moves it to the end of the map, so a live iterator would meet it again forever.
            yield* [...super.values()];
            return;
        }
        for (const id of [...this.allIds]) {
            const head = super.get(id) ?? this.headsById.get(id);
            if (head !== undefined) {
                yield head;
            }
        }
    }

    /**
     * The task ids of every conversation's user messages, in the order of {@link entries}, without hydrating cold rows
     * from disk: a cold row cannot change, so what it held when it was evicted is what it holds.
     */
    *userMessageTaskIds(): IterableIterator<readonly [id: string, taskIds: QaapUserMessageTaskIds]> {
        for (const id of this.coldIds.size === 0 ? [...super.keys()] : [...this.allIds]) {
            const hot = super.get(id);
            const head = this.headsById.get(id);
            const taskIds = hot ? toUserMessageTaskIds(hot) : head && this.coldTaskIds.get(head);
            if (taskIds) {
                yield [id, taskIds];
            }
        }
    }

    /** Keys of currently hot (in-memory) rows only — used by sweeps so cold clean rows are skipped. */
    hotKeys(): string[] {
        return [...super.keys()];
    }

    /** Hot (in-memory) conversation values only — does not hydrate cold rows. */
    hotValues(): IterableIterator<QaapAgentConversation> {
        return super.values();
    }

    override *keys(): MapIterator<string> {
        if (this.coldIds.size === 0) {
            yield* super.keys();
            return;
        }
        for (const id of this.allIds) {
            yield id;
        }
    }

    override *values(): MapIterator<QaapAgentConversation> {
        if (this.coldIds.size === 0) {
            yield* super.values();
            return;
        }
        for (const id of [...this.allIds]) {
            const conv = this.hydrateIfCold(id);
            if (conv !== undefined) {
                yield conv;
            }
        }
    }

    override *entries(): MapIterator<[string, QaapAgentConversation]> {
        if (this.coldIds.size === 0) {
            yield* super.entries();
            return;
        }
        for (const id of [...this.allIds]) {
            const conv = this.hydrateIfCold(id);
            if (conv !== undefined) {
                yield [id, conv];
            }
        }
    }

    override [Symbol.iterator](): MapIterator<[string, QaapAgentConversation]> {
        return this.entries();
    }

    override forEach(callbackfn: (value: QaapAgentConversation, key: string, map: Map<string, QaapAgentConversation>) => void, thisArg?: unknown): void {
        for (const [id, conv] of this.entries()) {
            callbackfn.call(thisArg, conv, id, this);
        }
    }

    /**
     * Stores the conversation and marks its row dirty.
     *
     * @param id conversation id.
     * @param conversation the conversation value to store.
     * @returns this map, as `Map.prototype.set` does.
     */
    override set(id: string, conversation: QaapAgentConversation): this {
        // Refresh LRU position by deleting before re-inserting into the backing hot Map.
        super.delete(id);
        super.set(id, conversation);
        this.allIds.add(id);
        this.coldIds.delete(id);
        this.headsById.delete(id);
        this.summariesById.set(id, toConversationSummary(conversation));
        this.ownerById.set(id, conversation.ownerLogin);
        this.dirtyIds.add(id);
        // Caller still holds `conversation`; re-check once on the next persist for in-place edits.
        this.readIds.add(id);
        this.deletedIds.delete(id);
        this.evictColdIfOverCap();
        return this;
    }

    override delete(id: string): boolean {
        const existedHot = super.delete(id);
        const existedCold = this.coldIds.delete(id);
        const hadPersisted = this.persistedHashes.delete(id);
        this.persistedBases.delete(id);
        this.allIds.delete(id);
        this.summariesById.delete(id);
        this.ownerById.delete(id);
        this.headsById.delete(id);
        this.dirtyIds.delete(id);
        this.readIds.delete(id);
        if (existedHot || existedCold || hadPersisted) {
            this.deletedIds.add(id);
        }
        return existedHot || existedCold;
    }

    override clear(): void {
        for (const id of this.keys()) {
            this.deletedIds.add(id);
        }
        this.dirtyIds.clear();
        this.readIds.clear();
        this.persistedHashes.clear();
        this.persistedBases.clear();
        this.coldIds.clear();
        this.allIds.clear();
        this.summariesById.clear();
        this.ownerById.clear();
        this.headsById.clear();
        super.clear();
    }

    /** Restores an already-persisted row without marking it dirty. */
    load(
        id: string,
        conversation: QaapAgentConversation,
        persistedHash: string,
        options?: { readonly hasPersistedBase?: boolean },
    ): void {
        super.set(id, conversation);
        this.dirtyIds.delete(id);
        this.deletedIds.delete(id);
        this.readIds.delete(id);
        this.allIds.add(id);
        this.coldIds.delete(id);
        this.headsById.delete(id);
        this.summariesById.set(id, toConversationSummary(conversation));
        this.ownerById.set(id, conversation.ownerLogin);
        this.persistedHashes.set(id, persistedHash);
        if (options?.hasPersistedBase === false) {
            this.persistedBases.delete(id);
        } else {
            this.persistedBases.set(id, conversation);
        }
    }

    markDirty(id: string): void {
        if (this.has(id)) {
            this.dirtyIds.add(id);
        }
    }

    pendingWrites(): QaapConversationPendingWrites {
        const upserts: Array<readonly [string, QaapAgentConversation]> = [];
        for (const id of this.dirtyIds) {
            const conversation = super.get(id);
            if (conversation !== undefined) {
                upserts.push([id, conversation]);
            }
        }
        return { upserts, deletes: [...this.deletedIds] };
    }

    acknowledge(writes: QaapConversationPendingWrites): void {
        for (const [id, conversation] of writes.upserts) {
            if (super.get(id) === conversation) {
                this.dirtyIds.delete(id);
            }
        }
        for (const id of writes.deletes) {
            this.deletedIds.delete(id);
        }
        this.evictColdIfOverCap();
    }

    readSinceLastCheck(): string[] {
        return [...this.readIds].filter(id => !this.dirtyIds.has(id) && super.has(id));
    }

    forgetRead(id: string): void {
        this.readIds.delete(id);
        this.evictColdIfOverCap();
    }

    persistedHash(id: string): string | undefined {
        return this.persistedHashes.get(id);
    }

    /**
     * Records the fingerprint of the row just written to `conv:<id>`. With `conversation`, that object also becomes the
     * persisted base: the hash and the base are always set as one pair, so a delta never pairs a base with another row's hash.
     * Without it the base is unknown, so it is dropped.
     */
    recordPersistedHash(id: string, hash: string, conversation?: QaapAgentConversation): void {
        if (conversation === undefined) {
            if (this.has(id)) {
                this.persistedHashes.set(id, hash);
                this.persistedBases.delete(id);
            }
            return;
        }
        if (super.get(id) === conversation) {
            this.persistedHashes.set(id, hash);
            this.persistedBases.set(id, conversation);
        }
    }

    /** Returns the hot snapshot matching `conv:<id>` on disk, if known. */
    persistedBase(id: string): QaapAgentConversation | undefined {
        return this.persistedBases.get(id);
    }

    hasPendingWrites(): boolean {
        return this.dirtyIds.size > 0 || this.deletedIds.size > 0;
    }

    /** Evicts oldest clean non-pinned entries beyond {@link maxHotEntries} when cold storage is enabled. */
    evictColdIfOverCap(): number {
        const storage = this.coldStorage;
        if (!storage || super.size <= this.maxHotEntries) {
            return 0;
        }
        let evicted = 0;
        for (const [id, conv] of super.entries()) {
            if (super.size <= this.maxHotEntries) {
                break;
            }
            if (this.dirtyIds.has(id) || this.readIds.has(id)) {
                continue;
            }
            if (conv.status === 'streaming') {
                continue;
            }
            if (storage.isPinned?.(id, conv)) {
                continue;
            }
            // Refresh summary and owner metadata before dropping the full document from RAM.
            this.summariesById.set(id, toConversationSummary(conv));
            this.ownerById.set(id, conv.ownerLogin);
            super.delete(id);
            this.markCold(id, conv);
            evicted++;
        }
        return evicted;
    }

    /** Records a row as cold and keeps its head, the only metadata {@link heads} can yield without loading it. */
    protected markCold(id: string, conversation: QaapAgentConversation): void {
        this.persistedBases.delete(id);
        this.coldIds.add(id);
        const head = toConversationHead(conversation);
        this.headsById.set(id, head);
        this.coldTaskIds.set(head, toUserMessageTaskIds(conversation));
    }

    protected hydrateIfCold(id: string): QaapAgentConversation | undefined {
        const hot = super.get(id);
        if (hot !== undefined) {
            // Touch LRU order when cold storage is active.
            if (this.coldStorage) {
                super.delete(id);
                super.set(id, hot);
            }
            return hot;
        }
        if (!this.coldIds.has(id) || !this.coldStorage) {
            return undefined;
        }
        const loaded = this.coldStorage.loadRow(id);
        if (loaded === undefined) {
            this.coldIds.delete(id);
            this.persistedBases.delete(id);
            this.allIds.delete(id);
            this.summariesById.delete(id);
            this.ownerById.delete(id);
            this.headsById.delete(id);
            return undefined;
        }
        this.coldIds.delete(id);
        this.headsById.delete(id);
        super.set(id, loaded);
        // A clean evicted row's retained hash is the fingerprint of the `conv:<id>` on disk, so `loaded` pairs with it.
        // A folded delta sidecar makes `loaded` differ from that row: record no base, so the next write compacts.
        if (this.persistedHashes.has(id) && !this.coldStorage.hasPendingDelta?.(id)) {
            this.persistedBases.set(id, loaded);
        } else {
            this.persistedBases.delete(id);
        }
        this.summariesById.set(id, toConversationSummary(loaded));
        this.ownerById.set(id, loaded.ownerLogin);
        this.evictColdIfOverCap();
        return loaded;
    }
}

/**
 * Metadata view of a conversation map for periodic code that does not need transcripts: the tracked map yields
 * {@link QaapTrackedConversationMap.heads} (cold rows are never hydrated), a plain `Map` (specs and fakes) yields its values.
 */
export function conversationHeads(conversations: Map<string, QaapAgentConversation>): Iterable<QaapAgentConversationHead> {
    return conversations instanceof QaapTrackedConversationMap ? conversations.heads() : conversations.values();
}

/** {@link QaapTrackedConversationMap.userMessageTaskIds} of any conversation map; a plain `Map` (specs and fakes) reads its values. */
export function conversationUserMessageTaskIds(
    conversations: Map<string, QaapAgentConversation>,
): Iterable<readonly [id: string, taskIds: QaapUserMessageTaskIds]> {
    return conversations instanceof QaapTrackedConversationMap
        ? conversations.userMessageTaskIds()
        : [...conversations].map(([id, conversation]) => [id, toUserMessageTaskIds(conversation)] as const);
}
