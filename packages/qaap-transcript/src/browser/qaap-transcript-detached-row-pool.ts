// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapBoundedLruMap } from '@theia/qaap-shared-core/lib/browser/qaap-bounded-lru-map';
import { TRANSCRIPT_MESSAGE_ID_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS } from './qaap-transcript-inline-approval-ui';
import { TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';

/** Rows kept across all closed conversations (roughly 15 conversations of 20 rows). */
export const TRANSCRIPT_DETACHED_ROW_POOL_LIMIT = 300;

const TRANSCRIPT_READING_ANCHOR_CLASS = 'theia-mod-transcript-reading-anchor';

/**
 * Keeps the settled message rows of conversations the reader switched away from, so switching back
 * moves them into the new list instead of re-rendering markdown and timelines from scratch.
 *
 * Rows are keyed by their render key (`data-qaap-row-render-key`), which embeds the conversation id
 * and the message fingerprint. A row only carries that key while it shows exactly that snapshot:
 * the full rebuild never stamps the tail or the compaction seam, and every in-place patch drops the
 * stamp. So a pooled row is only reused for a message whose content has not changed since; any
 * other message misses the pool and is rebuilt. Rows holding a pending approval are never pooled,
 * matching the same-conversation keyed reuse in the full rebuild.
 */
export class QaapTranscriptDetachedRowPool {

    protected readonly rows: QaapBoundedLruMap<string, HTMLElement>;

    constructor(limit: number = TRANSCRIPT_DETACHED_ROW_POOL_LIMIT) {
        this.rows = new QaapBoundedLruMap<string, HTMLElement>(limit);
    }

    get size(): number {
        return this.rows.size;
    }

    /** Keeps the stamped message rows currently under `messageHost` before it switches conversation. */
    stash(messageHost: HTMLElement): number {
        let stashed = 0;
        messageHost.querySelectorAll<HTMLElement>(`:scope > [${TRANSCRIPT_MESSAGE_ID_ATTR}]`).forEach(row => {
            const key = row.dataset.qaapRowRenderKey;
            if (!key || row.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}, .${TRANSCRIPT_APPROVAL_CARD_CLASS}`)) {
                return;
            }
            row.classList.remove(TRANSCRIPT_READING_ANCHOR_CLASS);
            row.querySelectorAll(`.${TRANSCRIPT_READING_ANCHOR_CLASS}`).forEach(element => element.classList.remove(TRANSCRIPT_READING_ANCHOR_CLASS));
            this.rows.set(key, row);
            stashed++;
        });
        return stashed;
    }

    /** Hands out (and forgets) the pooled row for `key`, if any. */
    take(key: string): HTMLElement | undefined {
        const row = this.rows.get(key);
        if (row) {
            this.rows.delete(key);
        }
        return row;
    }

    clear(): void {
        this.rows.clear();
    }
}
