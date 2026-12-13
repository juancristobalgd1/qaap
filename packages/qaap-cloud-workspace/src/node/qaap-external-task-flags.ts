// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_EXTERNAL_TASK_SOURCE_IDS, type QaapExternalTaskSourceId } from '../common/qaap-external-task';

/** One flag per source, all off by default (doc/qaap-external-task-inputs.md, doc/qaap-external-task-linear.md). */
export const QAAP_EXTERNAL_TASK_SOURCE_FLAGS: Readonly<Record<QaapExternalTaskSourceId, string>> = {
    github: 'QAAP_EXTERNAL_TASKS_GITHUB',
    linear: 'QAAP_EXTERNAL_TASKS_LINEAR',
    slack: 'QAAP_EXTERNAL_TASKS_SLACK',
};

const ON = /^(1|true|on|yes)$/i;

export function isQaapExternalTaskSourceEnabled(source: QaapExternalTaskSourceId, env: NodeJS.ProcessEnv = process.env): boolean {
    return ON.test(env[QAAP_EXTERNAL_TASK_SOURCE_FLAGS[source]]?.trim() ?? '');
}

/** `QAAP_EXTERNAL_TASKS_GITHUB=1` turns GitHub issue tasks on. */
export function isQaapExternalTasksGithubEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return isQaapExternalTaskSourceEnabled('github', env);
}

/** `QAAP_EXTERNAL_TASKS_LINEAR=1` turns tasks from Linear on. */
export function isQaapExternalTasksLinearEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return isQaapExternalTaskSourceEnabled('linear', env);
}

/** The shared path (intake route, notifier, tenant env) runs as soon as any source is on. */
export function isAnyQaapExternalTaskSourceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return QAAP_EXTERNAL_TASK_SOURCE_IDS.some(source => isQaapExternalTaskSourceEnabled(source, env));
}
