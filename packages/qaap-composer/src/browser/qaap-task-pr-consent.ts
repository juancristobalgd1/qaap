// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { taskPullRequestAwaitsConsent } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';

/**
 * Questions answered from the composer (`<conversation>|<owner/repo>`). Allow answers with the conversation as it was
 * before the pull request sync, still `awaiting-consent`; without this the next refresh would ask again.
 * Forgotten once the conversation stops waiting, so a later question (another repository) is asked.
 */
const answeredConsentKeys = new Set<string>();

/** Test seam: forgets the answered questions. */
export function resetTaskPullRequestConsentAnswers(): void {
    answeredConsentKeys.clear();
}

/** `task`: this pull request only. `repository`: every later task of the repository too, without asking. */
export type TaskPullRequestConsentScope = 'task' | 'repository';

/** Input of {@link resolveTaskPullRequestConsentAction}. */
export interface TaskPullRequestConsentActionInput {
    readonly summary: Pick<QaapAgentConversationSummaryDTO, 'id' | 'taskPullRequest' | 'taskPullRequestEnabled'>;
    /** Allows the pull request (`POST …/task-pull-request/consent`); reports a failure and rejects. */
    readonly allow: (scope: TaskPullRequestConsentScope) => Promise<void>;
}

/** The pull request of a finished task that only waits for the owner to say so. */
export interface TaskPullRequestConsentAction {
    /** `owner/repo` the pull request would be opened on. */
    readonly repository: string;
    /** `<conversation>|<owner/repo>`: changes when the question changes. */
    readonly key: string;
    /** Resolves once the answer is recorded; the caller has reported a failure, and it can be tried again. */
    readonly allow: (scope: TaskPullRequestConsentScope) => Promise<void>;
}

/** True while the task pull request is ready and only the owner's consent is missing. */
export function taskPullRequestConsentPending(
    summary: Pick<QaapAgentConversationSummaryDTO, 'taskPullRequest' | 'taskPullRequestEnabled'> | undefined,
): boolean {
    return !!summary && summary.taskPullRequestEnabled !== false && taskPullRequestAwaitsConsent(summary.taskPullRequest);
}

/** What the composer offers while the question waits, else `undefined`. Call it on every composer refresh. */
export function resolveTaskPullRequestConsentAction(input: TaskPullRequestConsentActionInput): TaskPullRequestConsentAction | undefined {
    if (!taskPullRequestConsentPending(input.summary)) {
        for (const answered of answeredConsentKeys) {
            if (answered.startsWith(`${input.summary.id}|`)) {
                answeredConsentKeys.delete(answered);
            }
        }
        return undefined;
    }
    const pr = input.summary.taskPullRequest!;
    const repository = `${pr.owner}/${pr.repo}`;
    const key = `${input.summary.id}|${repository}`;
    if (answeredConsentKeys.has(key)) {
        return undefined;
    }
    return { repository, key, allow: scope => input.allow(scope).then(() => { answeredConsentKeys.add(key); }) };
}
