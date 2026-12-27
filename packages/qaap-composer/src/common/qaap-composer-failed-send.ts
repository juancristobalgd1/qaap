// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const KEY = 'qaap.composerFailedSend.';
/** Past this, sending the same text again is a new message. */
const RETRY_WINDOW_MS = 10 * 60_000;

/**
 * The id of a follow-up whose send failed, so that sending the same message again (same text, agent, attachments and
 * plugins: the backend ignores everything but the id of one it has) is one message to it: a
 * POST that did arrive (only its answer was lost) is then not stored twice. Local storage, like the draft it belongs
 * to: both survive a reload and a closed tab.
 */
export class QaapComposerFailedSend {

    /** What makes two sends the same message. */
    static describe(text: string, agentId: string | undefined, variables: readonly { variable: { name: string }; arg?: string }[] | undefined,
        pluginIds: readonly string[] | undefined): string {
        return JSON.stringify([text.trim(), agentId, variables?.map(request => [request.variable.name, request.arg]), pluginIds]);
    }

    static remember(conversationId: string, message: string, clientMessageId: string): void {
        try {
            window.localStorage.setItem(KEY + conversationId, JSON.stringify({ message, clientMessageId, at: Date.now() }));
        } catch {
            /* no storage: a retry gets a new id, as before */
        }
    }

    /** The id to send `message` (see {@link describe}) with: the failed attempt's when it is a retry of it, else a new one. */
    static clientMessageId(conversationId: string, message: string): string {
        try {
            const failed = JSON.parse(window.localStorage.getItem(KEY + conversationId) ?? 'null');
            if (failed?.message === message && Date.now() - failed.at < RETRY_WINDOW_MS) {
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
