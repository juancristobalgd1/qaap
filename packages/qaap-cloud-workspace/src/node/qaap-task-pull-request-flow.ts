// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversation } from '../common/qaap-agent-conversation';

/**
 * `QAAP_TASK_PR` is on unless set to `0`, `off`, `false` or `no`. The task pull request service and the agent prompt
 * read the same switch through this function, so they can never disagree.
 */
export function isTaskPullRequestEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const value = env.QAAP_TASK_PR?.trim().toLowerCase();
    return !value || !['0', 'off', 'false', 'no'].includes(value);
}

/**
 * True when the conversation's turns end in a task pull request flow: the switch is on, the conversation has not turned
 * "Create PR when done" off, and it has a task pull request or was explicitly enabled. A conversation without either
 * (a fresh one, whose first turn has not been proposed yet) is not treated as a flow, so its prompt keeps the
 * "leave your changes uncommitted" wording. A finished (merged or closed) pull request still counts: the next change
 * starts a new one, so Qaap keeps committing the turns.
 */
export function isTaskPullRequestFlowActive(
    conv: Pick<QaapAgentConversation, 'taskPullRequestEnabled' | 'taskPullRequest'> | undefined,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    return !!conv && conv.taskPullRequestEnabled !== false && isTaskPullRequestEnvEnabled(env)
        && (!!conv.taskPullRequest || conv.taskPullRequestEnabled === true);
}
