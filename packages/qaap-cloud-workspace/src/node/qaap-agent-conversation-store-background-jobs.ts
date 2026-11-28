// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    retainBackgroundJobs,
    type QaapAgentBackgroundJob,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { type QaapAgentConversation, toConversationSummary } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

/**
 * Applies `mutate` to the conversation's background jobs (keeping running jobs plus the newest
 * finished ones), announces the summary and schedules a persist, like `recordPullRequestWatch`.
 */
export function recordBackgroundJobsExtracted(
    ctx: Pick<QaapAgentConversationStoreContext, 'conversations' | 'fire' | 'schedulePersist'>,
    conversationId: string,
    mutate: (jobs: readonly QaapAgentBackgroundJob[]) => readonly QaapAgentBackgroundJob[],
): QaapAgentConversation | undefined {
    const conv = ctx.conversations.get(conversationId);
    if (!conv) {
        return undefined;
    }
    const jobs = retainBackgroundJobs(mutate(conv.backgroundJobs ?? []));
    const next: QaapAgentConversation = { ...conv, backgroundJobs: jobs.length > 0 ? jobs : undefined, updatedAt: Date.now() };
    ctx.conversations.set(conversationId, next);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    ctx.schedulePersist();
    return next;
}
