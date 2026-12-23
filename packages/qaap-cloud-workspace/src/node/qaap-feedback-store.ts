// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_FEEDBACK_MAX_PER_LOGIN_PER_HOUR,
    QAAP_FEEDBACK_MAX_STORED_ENTRIES,
    QAAP_FEEDBACK_MAX_TEXT_LENGTH,
    cleanQaapFeedbackText,
    type QaapFeedbackContext,
    type QaapFeedbackEntry,
    type QaapFeedbackKind,
    type QaapFeedbackSource,
} from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';

const NAMESPACE = 'feedback';
const HOUR_MS = 60 * 60 * 1000;

/** Thrown when one login has sent its hourly share. Mapped to HTTP 429 by the endpoints. */
export class QaapFeedbackRateLimitError extends Error {
    constructor() {
        super(nls.localize('theia/qaap/feedback/rateLimited', 'You can send up to {0} messages per hour. Try again later.', QAAP_FEEDBACK_MAX_PER_LOGIN_PER_HOUR));
        this.name = 'QaapFeedbackRateLimitError';
    }
}

export interface QaapFeedbackNewEntry {
    readonly login: string;
    readonly kind: QaapFeedbackKind;
    readonly text: string;
    readonly context: QaapFeedbackContext;
    readonly source: QaapFeedbackSource;
}

/**
 * Feedback messages in the shared SQLite file (`feedback` namespace), one record per id. At most
 * {@link QAAP_FEEDBACK_MAX_STORED_ENTRIES} are kept: the oldest done ones go first, then the oldest.
 */
@injectable()
export class QaapFeedbackStore {

    protected sqlite: QaapSqliteStore | undefined;

    /** Stores a message for `login`. Throws {@link QaapFeedbackRateLimitError} over the hourly share. */
    create(input: QaapFeedbackNewEntry, now: number = Date.now()): QaapFeedbackEntry {
        const login = input.login.trim();
        const sent = this.list().filter(entry => entry.login.toLowerCase() === login.toLowerCase() && entry.createdAt > now - HOUR_MS);
        if (sent.length >= QAAP_FEEDBACK_MAX_PER_LOGIN_PER_HOUR) {
            throw new QaapFeedbackRateLimitError();
        }
        const entry: QaapFeedbackEntry = {
            id: randomUUID(),
            login,
            kind: input.kind,
            text: cleanQaapFeedbackText(input.text).trim().slice(0, QAAP_FEEDBACK_MAX_TEXT_LENGTH),
            context: input.context,
            source: input.source,
            createdAt: now,
        };
        this.getSqlite().set(entry.id, entry);
        this.prune();
        return entry;
    }

    get(id: string): QaapFeedbackEntry | undefined {
        return this.getSqlite().get<QaapFeedbackEntry>(id);
    }

    /** Every stored entry, newest first. */
    list(): QaapFeedbackEntry[] {
        return this.getSqlite().list<QaapFeedbackEntry>()
            .map(([, entry]) => entry)
            .sort((left, right) => right.createdAt - left.createdAt);
    }

    /** Marks an entry done (or open again). `undefined` when the id is unknown. */
    setDone(id: string, done: boolean, now: number = Date.now()): QaapFeedbackEntry | undefined {
        const entry = this.get(id);
        if (!entry) {
            return undefined;
        }
        const next: QaapFeedbackEntry = { ...entry, doneAt: done ? (entry.doneAt ?? now) : undefined };
        if (!done) {
            const { doneAt: _dropped, ...open } = next;
            this.getSqlite().set(id, open);
            return open;
        }
        this.getSqlite().set(id, next);
        return next;
    }

    /** The cap; a spec overrides it to check pruning without writing 2000 rows. */
    protected maxStoredEntries(): number {
        return QAAP_FEEDBACK_MAX_STORED_ENTRIES;
    }

    protected prune(): void {
        const entries = this.list();
        const overflow = entries.length - this.maxStoredEntries();
        if (overflow <= 0) {
            return;
        }
        const oldestFirst = (left: QaapFeedbackEntry, right: QaapFeedbackEntry): number => left.createdAt - right.createdAt;
        const done = entries.filter(entry => entry.doneAt !== undefined).sort(oldestFirst);
        const open = entries.filter(entry => entry.doneAt === undefined).sort(oldestFirst);
        for (const victim of [...done, ...open].slice(0, overflow)) {
            this.getSqlite().delete(victim.id);
        }
    }

    protected resolveDatabasePath(): string {
        return resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'feedback.json'));
    }

    /** Opened on first use, so a deployment that never takes feedback (a tenant) never opens the file. */
    protected getSqlite(): QaapSqliteStore {
        if (!this.sqlite) {
            this.sqlite = new QaapSqliteStore({ databasePath: this.resolveDatabasePath(), namespace: NAMESPACE });
        }
        return this.sqlite;
    }
}
