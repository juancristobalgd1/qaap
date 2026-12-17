// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { pullRequestWatchUrl, type QaapPullRequestWatch } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { QAAP_NOTICE_TRACE_ID_PREFIX } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { type QaapAgentConversation, toConversationSummary } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

/** What {@link recordTaskPullRequestExtracted} writes besides the task pull request itself. */
export interface QaapTaskPullRequestRecordOptions {
    /** Also link the thread to the PR (Work Hub inbox / PR chips), unless it is linked to another PR. */
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    /** Timeline note on the last agent message (failures, so they are never swallowed, and questions). */
    readonly traceNote?: string;
    /** The note is a neutral question or status, not a failure (shown without "Error:"). */
    readonly traceNotice?: boolean;
}

/**
 * Only arm on a trusted GitHub publish, never on a client-supplied link or a conversation refresh.
 * Keep explicit watches and respect Stop across subsequent pushes to the same PR.
 */
export function newPublicationWatch(conv: QaapAgentConversation, link: QaapLinkedPullRequest): QaapPullRequestWatch | undefined {
    const current = conv.pullRequestWatch;
    if (conv.archived || !link.number || link.state !== 'open' || current?.state === 'watching'
        || (current?.number === link.number && current.owner.toLowerCase() === link.owner.toLowerCase() && current.repo.toLowerCase() === link.repo.toLowerCase())) {
        return undefined;
    }
    const target = { owner: link.owner, repo: link.repo, number: link.number };
    return {
        ...target, url: pullRequestWatchUrl(target), startedAt: Date.now(), startedBy: 'task-pr',
        state: 'watching', mode: 'notify', lastSeen: { reviewIds: [], commentIds: [] },
    };
}

/** Stores the conversation's task pull request state, announces it and persists it. */
export function recordTaskPullRequestExtracted(
    ctx: QaapAgentConversationStoreContext,
    conversationId: string,
    taskPullRequest: QaapTaskPullRequest,
    options: QaapTaskPullRequestRecordOptions = {},
): QaapAgentConversation | undefined {
    const conv = ctx.conversations.get(conversationId);
    if (!conv) {
        return undefined;
    }
    let next: QaapAgentConversation = { ...conv, taskPullRequest, updatedAt: Date.now() };
    const link = options.linkedPullRequest;
    const existing = conv.linkedPullRequest;
    if (link && (!existing?.number || (existing.owner === link.owner && existing.repo === link.repo && existing.number === link.number))) {
        const watch = newPublicationWatch(conv, link);
        next = { ...next, linkedPullRequest: { ...existing, ...link }, ...(watch ? { pullRequestWatch: watch } : {}) };
    }
    let tracedMessageId: string | undefined;
    const traceNote = options.traceNote;
    if (traceNote) {
        const target = [...next.messages].reverse().find(message => message.role === 'agent');
        if (target) {
            const at = Date.now();
            tracedMessageId = target.id;
            next = {
                ...next,
                messages: next.messages.map(message => message.id === target.id
                    ? {
                        ...message,
                        traceEvents: [...(message.traceEvents ?? []), {
                            type: 'error' as const,
                            id: options.traceNotice ? `${QAAP_NOTICE_TRACE_ID_PREFIX}task-pr-${at}` : `task-pr-${at}`,
                            message: traceNote,
                            startedAt: at,
                        }],
                    }
                    : message),
            };
        }
    }
    ctx.conversations.set(conversationId, next);
    if (tracedMessageId) {
        ctx.publishFinalizedAgentMessage(conversationId, next, tracedMessageId);
    }
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
    return next;
}
