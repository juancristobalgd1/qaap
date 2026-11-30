// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The summary fields the tracker reads (a subset of the conversation summary DTO). */
export interface QaapPreviewReloadSummary {
    readonly id: string;
    readonly status: 'idle' | 'streaming' | 'settled' | 'failed';
    readonly linesAdded?: number;
    readonly linesRemoved?: number;
}

/**
 * Decides when a conversation's turn just ended having changed files, so the open preview of that
 * project can be reloaded. A static server (no hot reload) keeps showing the page it loaded before
 * the agent's edits until someone reloads it; users read that as "the preview shows the old version".
 *
 * The diff size (`linesAdded + linesRemoved` against the conversation baseline) is recorded when a
 * turn starts streaming and compared when it stops: a different size means the turn edited files.
 */
export class QaapPreviewReloadAfterTurnTracker {

    /** How long after a turn ends a late diff update still counts for that turn. */
    static readonly LATE_DIFF_WINDOW_MS = 15_000;

    /** Diff size of each conversation when its current turn started streaming. */
    protected readonly diffAtTurnStart = new Map<string, number>();
    /** Turns that ended with an unchanged diff: the stats may still arrive in a later event. */
    protected readonly endedUnchanged = new Map<string, { readonly size: number; readonly until: number }>();

    constructor(protected readonly now: () => number = () => Date.now()) { }

    /** Returns true exactly once per turn that ended (idle, settled or failed) having changed the diff. */
    observe(summary: QaapPreviewReloadSummary): boolean {
        const size = (summary.linesAdded ?? 0) + (summary.linesRemoved ?? 0);
        if (summary.status === 'streaming') {
            this.endedUnchanged.delete(summary.id);
            if (!this.diffAtTurnStart.has(summary.id)) {
                this.diffAtTurnStart.set(summary.id, size);
            }
            return false;
        }
        const atStart = this.diffAtTurnStart.get(summary.id);
        if (atStart !== undefined) {
            this.diffAtTurnStart.delete(summary.id);
            // A failed turn may still have written files; only the diff decides.
            if (size !== atStart) {
                return true;
            }
            this.endedUnchanged.set(summary.id, { size, until: this.now() + QaapPreviewReloadAfterTurnTracker.LATE_DIFF_WINDOW_MS });
            return false;
        }
        const ended = this.endedUnchanged.get(summary.id);
        if (!ended) {
            return false;
        }
        if (this.now() > ended.until) {
            this.endedUnchanged.delete(summary.id);
            return false;
        }
        if (size !== ended.size) {
            this.endedUnchanged.delete(summary.id);
            return true;
        }
        return false;
    }

    forget(conversationId: string): void {
        this.diffAtTurnStart.delete(conversationId);
        this.endedUnchanged.delete(conversationId);
    }
}
