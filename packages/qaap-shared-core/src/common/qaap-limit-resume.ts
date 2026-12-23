// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { parseAgentLimitResetAt } from './qaap-agent-limit-reset';

/** Settings → General: a task stopped by a usage limit goes on by itself when the limit resets. `ai-features.*` so the backend reads it. */
export const QAAP_CONTINUE_AFTER_LIMIT_PREF = 'ai-features.continueAfterLimit';

/** On unless the person turned it off. */
export function isQaapContinueAfterLimitOn(value: unknown): boolean {
    return value !== false;
}

/**
 * A reset further away than this (a weekly limit) is not waited for unless the person asks: days later the project has moved on,
 * and nobody expects an agent to start.
 */
export const QAAP_LIMIT_RESUME_AUTO_MAX_MS = 24 * 60 * 60 * 1000;

/** A failed turn that will run again when the agent's usage limit resets. */
export interface QaapLimitResume {
    readonly at: number;
    /**
     * The user message of the turn that failed; another message from the person replaces the wait. Once {@link firedAt} is set, the
     * message of the turn that continued it.
     */
    readonly messageId: string;
    /** How many times in a row this task was continued after a limit. */
    readonly attempt: number;
    /** Asked for in the conversation, so the Settings switch for automatic waits does not end it. */
    readonly byPerson?: boolean;
    /** Set once it ran. */
    readonly firedAt?: number;
}

interface LimitResumeMessage {
    readonly id: string;
    readonly role: string;
    readonly error?: string;
    readonly createdAt: number;
    readonly runFinishedAt?: number;
}

export interface QaapLimitResumeConversationView {
    readonly status: string;
    readonly messages: ReadonlyArray<LimitResumeMessage>;
    readonly limitResume?: QaapLimitResume;
}

function latestUserMessage(conv: QaapLimitResumeConversationView): LimitResumeMessage | undefined {
    return [...conv.messages].reverse().find(message => message.role === 'user');
}

/** The wait that still counts: the failed turn is the latest one, and it did not run again yet. */
export function activeQaapLimitResume(conv: QaapLimitResumeConversationView): QaapLimitResume | undefined {
    const resume = conv.limitResume;
    return resume && resume.firedAt === undefined && conv.status === 'failed' && latestUserMessage(conv)?.id === resume.messageId ? resume : undefined;
}

/** When the latest, failed turn could go on: the reset time its usage-limit error names. */
export function resolveQaapLimitResumeAt(conv: QaapLimitResumeConversationView, now = Date.now()): { readonly at: number; readonly messageId: string } | undefined {
    const user = latestUserMessage(conv);
    const last = conv.messages.at(-1);
    if (conv.status !== 'failed' || !user || !last) {
        return undefined;
    }
    // A relative time ("resets in 3h") counts from when the turn failed.
    const at = parseAgentLimitResetAt(last.error ?? user.error, last.runFinishedAt ?? last.createdAt);
    return at !== undefined && at > now ? { at, messageId: user.id } : undefined;
}
