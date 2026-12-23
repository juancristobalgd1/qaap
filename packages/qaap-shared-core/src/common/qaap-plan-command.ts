// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * `/plan <request>`: this one message runs in Plan mode (the agent reads and proposes, and changes nothing). Resolved by the
 * backend, so it means the same from the phone, the desktop, the queue and a task on another computer. The next message
 * without it runs normally.
 */
const PLAN_COMMAND = /^\/plan(?=\s|$)\s*/i;

export function isQaapPlanCommand(message: string | undefined): boolean {
    return PLAN_COMMAND.test(message?.trimStart() ?? '');
}

/** The request without the command, for a title. */
export function withoutQaapPlanCommand(message: string): string {
    return message.trimStart().replace(PLAN_COMMAND, '');
}
