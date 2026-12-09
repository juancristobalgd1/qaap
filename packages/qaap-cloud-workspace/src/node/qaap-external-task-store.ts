// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapExternalTaskStatus, QaapRelayedExternalTaskOutboxEntry } from '../common/qaap-external-task';
import { INDEX_PATH } from './qaap-agent-conversation-store-constants';

/** How long a delivery id is remembered (GitHub redelivers within hours, by hand within days). */
export const QAAP_EXTERNAL_TASK_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;

interface DeliveryRecord {
    readonly at: number;
}

interface IssueRecord {
    readonly conversationId: string;
    readonly at: number;
}

/** Statuses already told to the origin (issue comment + push), so each is told once. */
export interface QaapExternalTaskNotifiedRecord {
    readonly statuses: readonly string[];
}

const OUTBOX_PREFIX = 'outbox:';
const OUTBOX_SEQ_KEY = 'outbox-seq';
/** A relayed status nobody collected within a week is dropped (the control plane forgets the handle by then too). */
export const QAAP_EXTERNAL_TASK_OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many statuses wait at once; the oldest go first beyond it. */
export const QAAP_EXTERNAL_TASK_OUTBOX_MAX = 500;

interface OutboxSeqRecord {
    readonly next: number;
}

/**
 * Durable state of tasks started from outside the app, in the backend that owns the conversations
 * (doc/qaap-external-task-inputs.md): the authority for delivery dedup, the one-conversation-per-issue
 * key and which statuses were already posted back. Calls are synchronous SQLite, so a check-and-set
 * below cannot interleave with another delivery in this process.
 */
@injectable()
export class QaapExternalTaskStore {

    protected sqliteStore: QaapSqliteStore | undefined;
    protected claimsSincePrune = 0;

    /** `true` the first time `deliveryId` is seen within {@link QAAP_EXTERNAL_TASK_DELIVERY_TTL_MS}. */
    claimDelivery(deliveryId: string, now: number = Date.now()): boolean {
        const key = `delivery:${deliveryId}`;
        const store = this.getStore();
        const seen = store.get<DeliveryRecord>(key);
        if (seen && now - seen.at < QAAP_EXTERNAL_TASK_DELIVERY_TTL_MS) {
            return false;
        }
        store.set<DeliveryRecord>(key, { at: now });
        if (++this.claimsSincePrune >= 100) {
            this.claimsSincePrune = 0;
            this.pruneDeliveries(now);
        }
        return true;
    }

    /** The conversation an issue already started, if any. */
    conversationForIssue(source: string, repositoryId: number, issueNumber: number): string | undefined {
        return this.getStore().get<IssueRecord>(this.issueKey(source, repositoryId, issueNumber))?.conversationId;
    }

    /** Binds an issue to its conversation; `false` when another conversation already holds it. */
    bindIssue(source: string, repositoryId: number, issueNumber: number, conversationId: string, now: number = Date.now()): boolean {
        const key = this.issueKey(source, repositoryId, issueNumber);
        const store = this.getStore();
        const existing = store.get<IssueRecord>(key);
        if (existing && existing.conversationId !== conversationId) {
            return false;
        }
        store.set<IssueRecord>(key, { conversationId, at: now });
        return true;
    }

    unbindIssue(source: string, repositoryId: number, issueNumber: number): void {
        this.getStore().delete(this.issueKey(source, repositoryId, issueNumber));
    }

    /** The conversation a subject (`externalTaskSubjectKey`) already started, if any. Same rows as the GitHub issue keys. */
    conversationForSubject(source: string, subjectKey: string): string | undefined {
        return this.getStore().get<IssueRecord>(this.subjectStoreKey(source, subjectKey))?.conversationId;
    }

    /** Binds a subject to its conversation; `false` when another conversation already holds it. */
    bindSubject(source: string, subjectKey: string, conversationId: string, now: number = Date.now()): boolean {
        const key = this.subjectStoreKey(source, subjectKey);
        const store = this.getStore();
        const existing = store.get<IssueRecord>(key);
        if (existing && existing.conversationId !== conversationId) {
            return false;
        }
        store.set<IssueRecord>(key, { conversationId, at: now });
        return true;
    }

    unbindSubject(source: string, subjectKey: string): void {
        this.getStore().delete(this.subjectStoreKey(source, subjectKey));
    }

    /** Records `status` for `conversationId`; `false` when it was already recorded. */
    markNotified(conversationId: string, status: string): boolean {
        const key = `notified:${conversationId}`;
        const store = this.getStore();
        const statuses = store.get<QaapExternalTaskNotifiedRecord>(key)?.statuses ?? [];
        if (statuses.includes(status)) {
            return false;
        }
        store.set<QaapExternalTaskNotifiedRecord>(key, { statuses: [...statuses, status].slice(-50) });
        return true;
    }

    /**
     * {@link markNotified} and the outbox entry for a relayed source in ONE write: a crash between the two can
     * neither lose the status (marked, never queued) nor repeat it. `false` when `key` was already told.
     */
    enqueueRelayed(conversationId: string, key: string, handle: string, status: QaapExternalTaskStatus, now: number = Date.now()): boolean {
        const notifiedKey = `notified:${conversationId}`;
        const store = this.getStore();
        const statuses = store.get<QaapExternalTaskNotifiedRecord>(notifiedKey)?.statuses ?? [];
        if (statuses.includes(key)) {
            return false;
        }
        const seq = store.get<OutboxSeqRecord>(OUTBOX_SEQ_KEY)?.next ?? 1;
        const entry: QaapRelayedExternalTaskOutboxEntry = { seq, handle, conversationId, key, status, at: now };
        store.applyBatch<unknown>([
            [notifiedKey, { statuses: [...statuses, key].slice(-50) } satisfies QaapExternalTaskNotifiedRecord],
            [this.outboxKey(seq), entry],
            [OUTBOX_SEQ_KEY, { next: seq + 1 } satisfies OutboxSeqRecord],
        ], this.outboxOverflow(store, now));
        return true;
    }

    /** The oldest waiting relayed statuses, in order. */
    listOutbox(limit: number = 100): QaapRelayedExternalTaskOutboxEntry[] {
        const entries: QaapRelayedExternalTaskOutboxEntry[] = [];
        for (const [, json] of this.getStore().listRawPage(OUTBOX_PREFIX, undefined, Math.max(1, Math.min(limit, QAAP_EXTERNAL_TASK_OUTBOX_MAX)))) {
            try {
                entries.push(JSON.parse(json) as QaapRelayedExternalTaskOutboxEntry);
            } catch {
                // A row that does not parse is skipped; it expires with the others.
            }
        }
        return entries;
    }

    /** Removes the statuses the control plane posted (unknown sequence numbers are ignored). */
    ackOutbox(seqs: readonly number[]): number {
        const keys = [...new Set(seqs.filter(seq => Number.isSafeInteger(seq) && seq > 0))].map(seq => this.outboxKey(seq));
        const store = this.getStore();
        const present = keys.filter(key => store.getRaw(key) !== undefined);
        if (present.length) {
            store.applyBatch([], present);
        }
        return present.length;
    }

    /** Closes the database connection (Windows cannot delete an open SQLite file); the next call reopens it. */
    close(): void {
        this.sqliteStore?.close();
    }

    protected pruneDeliveries(now: number): void {
        const store = this.getStore();
        for (const [key, value] of store.list<DeliveryRecord>()) {
            if (key.startsWith('delivery:') && now - (value?.at ?? 0) >= QAAP_EXTERNAL_TASK_DELIVERY_TTL_MS) {
                store.delete(key);
            }
        }
    }

    protected issueKey(source: string, repositoryId: number, issueNumber: number): string {
        return this.subjectStoreKey(source, `${repositoryId}#${issueNumber}`);
    }

    protected subjectStoreKey(source: string, subjectKey: string): string {
        return `issue:${source}:${subjectKey}`;
    }

    protected outboxKey(seq: number): string {
        return `${OUTBOX_PREFIX}${String(seq).padStart(16, '0')}`;
    }

    /** Keys to drop so the outbox stays bounded: entries past the TTL, then the oldest beyond the cap. */
    protected outboxOverflow(store: QaapSqliteStore, now: number): string[] {
        const rows = store.listRawPage(OUTBOX_PREFIX, undefined, QAAP_EXTERNAL_TASK_OUTBOX_MAX + 1);
        const drop: string[] = [];
        rows.forEach(([key, json], index) => {
            let at = 0;
            try {
                at = (JSON.parse(json) as { at?: number }).at ?? 0;
            } catch {
                // Unparseable: drop it.
            }
            if (now - at >= QAAP_EXTERNAL_TASK_OUTBOX_TTL_MS || index < rows.length - (QAAP_EXTERNAL_TASK_OUTBOX_MAX - 1)) {
                drop.push(key);
            }
        });
        return drop;
    }

    protected databasePath(): string {
        return resolveQaapSqlitePath(INDEX_PATH);
    }

    protected getStore(): QaapSqliteStore {
        if (!this.sqliteStore) {
            const databasePath = this.databasePath();
            fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
            this.sqliteStore = new QaapSqliteStore({ databasePath, namespace: 'external-tasks' });
        }
        return this.sqliteStore;
    }
}
