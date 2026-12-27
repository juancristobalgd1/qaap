// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const KEY = 'qaap.composerFailedSend.';
/** Past this, sending the same text again is a new message. */
const RETRY_WINDOW_MS = 10 * 60_000;

/**
 * The id of a follow-up whose send failed, so that sending the same text again is the same message to the backend: a
 * POST that did arrive (only its answer was lost) is then not stored twice. Local storage, like the draft it belongs
 * to: both survive a reload and a closed tab.
 */
export class QaapComposerFailedSend {

    static remember(conversationId: string, text: string, clientMessageId: string): void {
        try {
            window.localStorage.setItem(KEY + conversationId, JSON.stringify({ text: text.trim(), clientMessageId, at: Date.now() }));
        } catch {
            /* no storage: a retry gets a new id, as before */
        }
    }

    /** The id to send `text` with: the failed attempt's when it is a retry of it, else a new one. */
    static clientMessageId(conversationId: string, text: string): string {
        try {
            const failed = JSON.parse(window.localStorage.getItem(KEY + conversationId) ?? 'null');
            if (failed?.text === text.trim() && Date.now() - failed.at < RETRY_WINDOW_MS) {
                return failed.clientMessageId;
            }
        } catch {
            /* unreadable: a new message */
        }
        return `pending-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }

    static forget(conversationId: string): void {
        try {
            window.localStorage.removeItem(KEY + conversationId);
        } catch {
            /* nothing to forget */
        }
    }
}
