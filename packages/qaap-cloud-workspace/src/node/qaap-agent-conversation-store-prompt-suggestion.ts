// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { toConversationSummary, type QaapAgentConversation } from '../common/qaap-agent-conversation';
import type { QaapAgentTaskPromptSuggestionEvent } from '../common/qaap-agent-task';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

type PromptSuggestionStoreContext = Pick<QaapAgentConversationStoreContext, 'conversations' | 'fire' | 'persist'>;

/**
 * Stores the harness's predicted next prompt on the conversation whose LATEST user turn ran `event.taskId`. It
 * arrives seconds after that turn settled: when the user already sent another message (or retried, rewound, or a
 * newer turn started) it belongs to nothing current and is dropped. Summaries then offer it only while that turn
 * stays the latest and nothing runs (`currentQaapPromptSuggestion`), so a later message hides it with no clean-up.
 * Returns the conversation it was stored on.
 */
export function recordConversationPromptSuggestion(ctx: PromptSuggestionStoreContext, event: QaapAgentTaskPromptSuggestionEvent): QaapAgentConversation | undefined {
    for (const [conversationId, conv] of ctx.conversations) {
        if (latestUserMessageTaskId(conv) !== event.taskId) {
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

function latestUserMessageTaskId(conv: QaapAgentConversation): string | undefined {
    for (let index = conv.messages.length - 1; index >= 0; index--) {
        const message = conv.messages[index];
        if (message.role === 'user') {
            return message.taskId;
        }
    }
    return undefined;
}
