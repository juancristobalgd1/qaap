// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { pullRequestWatchUrl, type QaapPullRequestWatch } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import { isTaskPullRequestFinished, type QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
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

/** Same pull request (repository compared case-insensitively, number required). */
function samePullRequest(
    a: { readonly owner: string; readonly repo: string; readonly number?: number } | undefined,
    b: { readonly owner: string; readonly repo: string; readonly number?: number } | undefined,
): boolean {
    return !!a && !!b && a.number !== undefined && a.number === b.number
        && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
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
    // The task's finished pull request (merged or closed) hands its link over to the task's next PR. The link of any other
    // publication is never overwritten: it stays, and the new PR gets no watch from here.
    // The finished predecessor is the stored record, or, once an intermediate record of the new branch replaced it, the PR the
    // new record says it follows (`divergence.previousNumber` with a `previousState`).
    const stored = conv.taskPullRequest;
    const follows = taskPullRequest.divergence?.previousState && taskPullRequest.divergence.previousNumber !== undefined
        ? { owner: taskPullRequest.owner, repo: taskPullRequest.repo, number: taskPullRequest.divergence.previousNumber }
        : undefined;
    const predecessor = stored && isTaskPullRequestFinished(stored) ? stored : follows;
    const handsOver = !!link && !!predecessor && samePullRequest(existing, predecessor);
    if (link && (!existing?.number || handsOver || samePullRequest(existing, link))) {
        // The finished PR's watch is not this publication's: it is replaced (one watch slot per conversation). A watch on
        // the new PR already armed (autofix) still wins, see newPublicationWatch.
        const staleWatch = handsOver && samePullRequest(conv.pullRequestWatch, predecessor) ? { ...conv, pullRequestWatch: undefined } : conv;
        const watch = newPublicationWatch(staleWatch, link);
        next = {
            ...next,
            linkedPullRequest: handsOver ? { ...link } : { ...existing, ...link },
            ...(watch ? { pullRequestWatch: watch } : {}),
        };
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
