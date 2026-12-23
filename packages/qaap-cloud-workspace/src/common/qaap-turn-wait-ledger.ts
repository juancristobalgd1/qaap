// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Key of one running turn: its conversation plus the task id of its user message. A new turn in the
 * same conversation gets a new key, so the wait of an earlier turn is never carried over.
 */
export function turnWaitKey(conversationId: string, taskId: string): string {
    return `${conversationId}\n${taskId}`;
}

/** What the ledger knows about one running turn after a sweep. */
export interface QaapTurnWaitObservation {
    /** Total time of the approval episodes that have ended, in ms. */
    readonly waitedMs: number;
    /** Last sweep that still saw an approval pending before the most recent episode ended. */
    readonly lastWaitSeenMs?: number;
}

interface QaapTurnWaitEntry {
    waitedMs: number;
    /** Start of the open episode, while an approval is pending. */
    episodeStartMs?: number;
    /** Last sweep that saw the open episode. */
    lastSeenMs?: number;
    lastWaitSeenMs?: number;
}

/**
 * Memory-only record of how long each running turn waited for the user's approval, so the turn
 * watchdog can count working time instead of wall-clock time. It is lost at a restart by design.
 *
 * Each sweep reports whether an approval is pending. An episode runs from its first sighting to the
 * sweep that no longer sees one; overlapping requests belong to the same episode and count once.
 * Time is measured between sweeps, so a wait is counted up to the last sweep that saw it.
 */
export class QaapTurnWaitLedger {
    protected readonly entries = new Map<string, QaapTurnWaitEntry>();

    /** Number of turns currently tracked. */
    get size(): number {
        return this.entries.size;
    }

    /**
     * Record one sweep for a running turn.
     *
     * @param approvalSinceMs when the oldest pending approval of the turn was asked, or `undefined`
     * when none is pending.
     */
    observe(key: string, nowMs: number, approvalSinceMs: number | undefined): QaapTurnWaitObservation {
        let entry = this.entries.get(key);
        if (!entry) {
            entry = { waitedMs: 0 };
            this.entries.set(key, entry);
        }
        if (approvalSinceMs !== undefined) {
            if (entry.episodeStartMs === undefined) {
                entry.episodeStartMs = approvalSinceMs;
            }
            entry.lastSeenMs = nowMs;
        } else if (entry.episodeStartMs !== undefined) {
            entry.waitedMs += Math.max(0, (entry.lastSeenMs ?? entry.episodeStartMs) - entry.episodeStartMs);
            entry.lastWaitSeenMs = entry.lastSeenMs;
            entry.episodeStartMs = undefined;
            entry.lastSeenMs = undefined;
        }
        return entry.lastWaitSeenMs === undefined
            ? { waitedMs: entry.waitedMs }
            : { waitedMs: entry.waitedMs, lastWaitSeenMs: entry.lastWaitSeenMs };
    }

    /** Drop every turn that is not in `activeKeys`: it ended or changed. */
    retainOnly(activeKeys: ReadonlySet<string>): void {
        for (const key of [...this.entries.keys()]) {
            if (!activeKeys.has(key)) {
                this.entries.delete(key);
            }
        }
    }
}
