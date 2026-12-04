// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversation } from '../common/qaap-agent-conversation';

/** Pending SQLite writes: current dirty values to upsert and ids to delete. */
export interface QaapConversationPendingWrites {
    readonly upserts: ReadonlyArray<readonly [id: string, conversation: QaapAgentConversation]>;
    readonly deletes: readonly string[];
}

/**
 * Tracked `Map` of live conversations for row-per-conversation SQLite persistence.
 *
 * Maintains the structural invariants:
 * - `dirtyIds ∩ deletedIds = ∅`
 * - `dirtyIds ⊆ keys(this)`, `readIds ⊆ keys(this)`, `keys(persistedHashes) ⊆ keys(this)`
 * - `acknowledge` only clears a dirty entry when its current object reference still matches the
 *   acknowledged snapshot, preventing lost updates under interleaved mutations.
 */
export class QaapTrackedConversationMap extends Map<string, QaapAgentConversation> {

    protected readonly dirtyIds = new Set<string>();
    protected readonly deletedIds = new Set<string>();
    protected readonly readIds = new Set<string>();
    protected readonly persistedHashes = new Map<string, string>();

    override get(id: string): QaapAgentConversation | undefined {
        const conversation = super.get(id);
        if (conversation !== undefined) {
            this.readIds.add(id);
        }
        return conversation;
    }

    /** Reads without recording `id` in `readIds` (for persistence internals). */
    peek(id: string): QaapAgentConversation | undefined {
        return super.get(id);
    }

    override set(id: string, conversation: QaapAgentConversation): this {
        super.set(id, conversation);
        this.dirtyIds.add(id);
        // Caller still holds `conversation`; re-check once on the next persist for in-place edits.
        this.readIds.add(id);
        this.deletedIds.delete(id);
        return this;
    }

    override delete(id: string): boolean {
        const existed = super.delete(id);
        const hadPersisted = this.persistedHashes.delete(id);
        this.dirtyIds.delete(id);
        this.readIds.delete(id);
        if (existed || hadPersisted) {
            this.deletedIds.add(id);
        }
        return existed;
    }

    override clear(): void {
        for (const id of this.keys()) {
            this.deletedIds.add(id);
        }
        this.dirtyIds.clear();
        this.readIds.clear();
        this.persistedHashes.clear();
        super.clear();
    }

    /** Restores an already-persisted row without marking it dirty. */
    load(id: string, conversation: QaapAgentConversation, persistedHash: string): void {
        super.set(id, conversation);
        this.dirtyIds.delete(id);
        this.deletedIds.delete(id);
        this.readIds.delete(id);
        this.persistedHashes.set(id, persistedHash);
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
    }

    readSinceLastCheck(): string[] {
        return [...this.readIds].filter(id => !this.dirtyIds.has(id));
    }

    forgetRead(id: string): void {
        this.readIds.delete(id);
    }

    persistedHash(id: string): string | undefined {
        return this.persistedHashes.get(id);
    }

    recordPersistedHash(id: string, hash: string, conversation?: QaapAgentConversation): void {
        if (conversation !== undefined ? super.get(id) === conversation : this.has(id)) {
            this.persistedHashes.set(id, hash);
        }
    }

    hasPendingWrites(): boolean {
        return this.dirtyIds.size > 0 || this.deletedIds.size > 0;
    }
}
