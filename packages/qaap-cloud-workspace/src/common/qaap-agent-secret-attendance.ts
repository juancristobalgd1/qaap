// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentTaskDelegationRole } from './qaap-agent-task';

/** The task fields that decide how a turn's `request_secret` attendance is read. */
export interface QaapSecretAttendanceTask {
    readonly startedByPerson?: boolean;
    readonly delegationRole?: QaapAgentTaskDelegationRole;
    readonly secretAttendedViaParentTaskId?: string;
}

/**
 * A top-level attended turn: a person's turn, including one typed directly into a delegated helper's conversation after
 * the turn that started the helper ended. It has no parent liveness check, no helper framing, no parent cap, and it is
 * not aborted with a parent. Only a `child` turn started by the delegation service is a helper.
 */
export function isQaapSecretPersonTurn(task: QaapSecretAttendanceTask): boolean {
    return task.startedByPerson === true && task.delegationRole !== 'child';
}

/** The parent task a turn is attended through as a helper, or undefined for a top-level person turn. */
export function qaapSecretAttendedParentTaskId(task: QaapSecretAttendanceTask): string | undefined {
    return isQaapSecretPersonTurn(task) ? undefined : task.secretAttendedViaParentTaskId;
}
