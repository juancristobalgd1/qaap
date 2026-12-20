// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversation } from '../common/qaap-agent-conversation';

/**
 * What a task family does on the other side of a handoff (`doc/qaap-move-to-device-handoff.md`): every member whose work
 * is not finished continues there, not only the root. A member is unfinished when a turn runs in it, or when its last
 * message is a user message nobody answered (a helper that was queued or had just been given its task).
 */
export class QaapHandoffFamilyContinuation {

    /** The last thing in the conversation is a user message with no reply: its work never happened. */
    static hasUnansweredUserMessage(conversation: Pick<QaapAgentConversation, 'messages'>): boolean {
        return conversation.messages[conversation.messages.length - 1]?.role === 'user';
    }

    /** A turn runs (`busy`) or the task was given and never answered: it continues on the other side. */
    static needsContinuation(conversation: Pick<QaapAgentConversation, 'messages'>, busy: boolean): boolean {
        return busy || QaapHandoffFamilyContinuation.hasUnansweredUserMessage(conversation);
    }

    /** The direct children (delegated subtasks) of `parentId` among `members`, in the order given. */
    static childrenOf(members: readonly Pick<QaapAgentConversation, 'id' | 'title' | 'parentConversationId'>[], parentId: string): Array<{ readonly id: string; readonly title: string }> {
        return members.filter(member => member.parentConversationId === parentId).map(member => ({ id: member.id, title: member.title }));
    }

    /**
     * The continuation message of one member: `base`, and for a parent that delegated work, the reminder that its existing
     * subtasks moved with it and keep going, so it consults those instead of delegating the same work again.
     */
    static messageFor(base: string, children: readonly { readonly id: string; readonly title: string }[]): string {
        if (children.length === 0) {
            return base;
        }
        const list = children.map(child => `- "${child.title || child.id}" (${child.id})`).join('\n');
        return `${base}\n\nThe subtasks you already delegated moved together with you and continue on their own; do NOT delegate them again `
            + `and do not create duplicates. They are:\n${list}\n`
            + 'Wait for those existing subtasks (or look at their state and results) and build on them. Create a new subtask only for work that is genuinely not covered by one of them.';
    }

    /** Members ordered so that helpers continue before the conversation that delegated to them. */
    static helpersFirst<T extends { readonly conversationId: string }>(requests: readonly T[],
        parentOf: (conversationId: string) => string | undefined): T[] {
        const ids = new Set(requests.map(request => request.conversationId));
        const parents = new Set<string>();
        for (const request of requests) {
            const parent = parentOf(request.conversationId);
            if (parent && ids.has(parent)) {
                parents.add(parent);
            }
        }
        return [...requests.filter(request => !parents.has(request.conversationId)), ...requests.filter(request => parents.has(request.conversationId))];
    }
}
