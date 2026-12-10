// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Conversations whose send POST has not been answered yet, counted per conversation because queued
 * follow-ups can overlap. While one is pending, `streaming` is only the client's optimistic state and
 * the stream-health exemption for a live stream does not apply.
 */
const pendingSendPostCounts = new Map<string, number>();

/** Marks a send POST as in flight for the conversation. Pair every call with {@link endTranscriptSendPost}. */
export function beginTranscriptSendPost(conversationId: string): void {
    pendingSendPostCounts.set(conversationId, (pendingSendPostCounts.get(conversationId) ?? 0) + 1);
}

/** Marks one send POST as answered or failed for the conversation. */
export function endTranscriptSendPost(conversationId: string): void {
    const remaining = (pendingSendPostCounts.get(conversationId) ?? 0) - 1;
    if (remaining > 0) {
        pendingSendPostCounts.set(conversationId, remaining);
    } else {
        pendingSendPostCounts.delete(conversationId);
    }
}

/** Whether a send POST for the conversation is still unanswered. */
export function isTranscriptSendPostPending(conversationId: string): boolean {
    return pendingSendPostCounts.has(conversationId);
}
