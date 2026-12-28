// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { toConversationSummary, type QaapAgentConversation } from '../common/qaap-agent-conversation';
import type { QaapAgentTaskPromptSuggestionEvent } from '../common/qaap-agent-task';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { conversationUserMessageTaskIds } from './qaap-tracked-conversation-map';

type PromptSuggestionStoreContext = Pick<QaapAgentConversationStoreContext, 'conversations' | 'fire' | 'persist'>;

/**
 * Stores the harness's predicted next prompt on the conversation whose LATEST user turn ran `event.taskId`. It
 * arrives seconds after that turn settled: when the user already sent another message (or retried, rewound, or a
 * newer turn started) it belongs to nothing current and is dropped. Summaries then offer it only while that turn
 * stays the latest and nothing runs (`currentQaapPromptSuggestion`), so a later message hides it with no clean-up.
 * Returns the conversation it was stored on.
 */
export function recordConversationPromptSuggestion(ctx: PromptSuggestionStoreContext, event: QaapAgentTaskPromptSuggestionEvent): QaapAgentConversation | undefined {
    // This runs after every turn: only the conversation it belongs to is read, never the stored transcripts of the rest.
    for (const [conversationId, taskIds] of conversationUserMessageTaskIds(ctx.conversations)) {
        const conv = taskIds[taskIds.length - 1] === event.taskId ? ctx.conversations.get(conversationId) : undefined;
        if (!conv) {
            continue;
        }
        if (conv.delegation) {
            // A delegated child has no one typing at its composer.
            return undefined;
        }
        if (conv.promptSuggestion?.taskId === event.taskId && conv.promptSuggestion.text === event.text) {
            return conv;
        }
        // `updatedAt` stays: a prediction is not activity, and must not reorder the task list.
        const next: QaapAgentConversation = { ...conv, promptSuggestion: { text: event.text, taskId: event.taskId } };
        ctx.conversations.set(conversationId, next);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
        void ctx.persist();
        return next;
    }
    return undefined;
}
