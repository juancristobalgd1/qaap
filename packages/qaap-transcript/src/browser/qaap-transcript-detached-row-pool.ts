// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapBoundedLruMap } from '@theia/qaap-shared-core/lib/browser/qaap-bounded-lru-map';
import { fingerprintTranscriptMessage, TRANSCRIPT_MESSAGE_ID_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveTranscriptEffectiveStatus } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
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
 *
 * A row also shows conversation-level state its key does not cover: Edit/Undo/Retry on user turns
 * depend on the run status and on which user turn is the latest, agent rows on whether a later turn
 * succeeded, footers and closing reports on what follows. So every row built by the full rebuild is
 * stamped with {@link contextKey} of the conversation it was built for, and a pooled row is handed
 * out only when the incoming conversation has the very same context; otherwise it is dropped and
 * rebuilt (a run that settled, or got new messages, while another conversation was open).
 */
export class QaapTranscriptDetachedRowPool {

    protected readonly rows: QaapBoundedLruMap<string, HTMLElement>;

    constructor(limit: number = TRANSCRIPT_DETACHED_ROW_POOL_LIMIT) {
        this.rows = new QaapBoundedLruMap<string, HTMLElement>(limit);
    }

    get size(): number {
        return this.rows.size;
    }

    /** Conversation-level state a message row reads at construction (beyond its own message). */
    contextKey(conv: QaapAgentConversationDTO): string {
        const last = conv.messages[conv.messages.length - 1];
        const lastUserMessageId = [...conv.messages].reverse().find(message => message.role === 'user')?.id ?? '';
        return [
            conv.id,
            conv.status,
            resolveTranscriptEffectiveStatus(conv),
            conv.messages.length,
            lastUserMessageId,
            last ? `${last.id}:${fingerprintTranscriptMessage(last)}` : '',
            `${conv.contextCompaction?.status ?? ''}:${conv.contextCompaction?.completedAt ?? ''}:${conv.contextCompaction?.compactedMessageCount ?? 0}`,
        ].join('|');
    }

    /** Records the conversation context a freshly built row was rendered for. */
    stamp(row: HTMLElement, contextKey: string): void {
        row.dataset.qaapRowContextKey = contextKey;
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

    /**
     * Hands out (and forgets) the pooled row for `key` when it was built for `contextKey`; a row
     * built under another conversation context is dropped so the caller rebuilds it.
     */
    take(key: string, contextKey?: string): HTMLElement | undefined {
        const row = this.rows.get(key);
        if (!row) {
            return undefined;
        }
        this.rows.delete(key);
        if (contextKey !== undefined && row.dataset.qaapRowContextKey !== contextKey) {
            return undefined;
        }
        return row;
    }

    clear(): void {
        this.rows.clear();
    }
}
