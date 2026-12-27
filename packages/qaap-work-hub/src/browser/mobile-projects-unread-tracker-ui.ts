// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import { QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';

/** Panel state the unread tracker reads; every field is owned by the Work Hub panel. */
export interface MobileProjectsUnreadTrackerHost {
    readonly conversationFlags: MobileProjectsConversationFlags | undefined;
    readonly conversations?: { findSummaryById(id: string): QaapAgentConversationSummaryDTO | undefined };
    readonly transcriptOpenSummaryId: string | undefined;
    readonly transcriptOpenSummary: QaapAgentConversationSummaryDTO | undefined;
    readonly visible: boolean;
}

/**
 * Single owner of the "unread reply" high-water mark. The transcript (sheet or Agents Hub inline)
 * is the only place a user reads a conversation, so every entry point that opens it, every summary
 * tick while it stays open, and its close all funnel through here — no row or hub needs to call
 * `markRead` itself.
 */
export class MobileProjectsUnreadTrackerUi {
    constructor(protected readonly host: MobileProjectsUnreadTrackerHost) { }

    /** Opening a conversation acknowledges everything the agent wrote so far. */
    markConversationOpened(summary: QaapAgentConversationSummaryDTO): void {
        this.markRead(summary.id, Math.max(summary.updatedAt, summary.lastAgentActivityAt ?? 0));
    }

    /** Bulk-acknowledges a list of conversations (e.g. "Mark read" in the Ready sidebar filter). */
    markConversationsRead(summaries: readonly QaapAgentConversationSummaryDTO[]): void {
        const now = Date.now();
        for (const summary of summaries) {
            this.markRead(summary.id, Math.max(summary.updatedAt ?? 0, summary.lastAgentActivityAt ?? 0, now));
        }
    }

    /**
     * A summary tick for the open conversation is being read live: advance the mark so the
     * row never lights up while the user is looking at it. Ticks for other conversations and
     * ticks while the Work Hub is hidden are ignored.
     */
    syncOpenConversationRead(conversationId?: string): void {
        const openId = this.host.transcriptOpenSummaryId;
        if (!openId || !this.host.visible || (conversationId !== undefined && conversationId !== openId)) {
            return;
        }
        this.markRead(openId, 0);
        // The end of a turn is saved at once; while it streams, saves are spaced out.
        const summary = this.host.conversations?.findSummaryById(openId) ?? this.host.transcriptOpenSummary;
        if (summary && summary.status !== 'streaming') {
            this.host.conversationFlags?.flushReadMark(openId);
        }
    }

    /** Closing (or replacing) the transcript records the last `updatedAt` the user had on screen. */
    markOpenConversationClosed(): void {
        const openId = this.host.transcriptOpenSummaryId;
        if (openId) {
            this.markRead(openId, 0);
            this.host.conversationFlags?.flushReadMark(openId);
        }
    }

    protected markRead(conversationId: string, updatedAt: number): void {
        if (!this.host.conversationFlags || conversationId === QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID) {
            return;
        }
        const latest = this.latestUpdatedAt(conversationId, updatedAt);
        if (latest > 0) {
            this.host.conversationFlags.markRead(conversationId, latest);
        }
    }

    /**
     * Store summary wins over the caller's copy, which may be a stale list snapshot. Live deltas stamp
     * `updatedAt` with the client clock, so the agent's own activity time counts too.
     */
    protected latestUpdatedAt(conversationId: string, fallback: number): number {
        const seenAt = (summary: QaapAgentConversationSummaryDTO | undefined): number =>
            summary ? Math.max(summary.updatedAt, summary.lastAgentActivityAt ?? 0) : 0;
        const stored = seenAt(this.host.conversations?.findSummaryById(conversationId));
        const open = this.host.transcriptOpenSummary?.id === conversationId ? seenAt(this.host.transcriptOpenSummary) : 0;
        return Math.max(fallback, stored, open);
    }
}
