// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { isQaapPlanCommand } from './qaap-plan-command';

/**
 * Prompt suggestions: the next prompt a harness predicts once a turn ends (Claude Code's
 * `--prompt-suggestions`), as ghost text in the empty composer of that conversation. Qaap adds only one of its own: after a
 * `/plan` turn, to carry the plan out.
 */

/** The harness's predicted next prompt, tied to the task (turn) that produced it. */
export interface QaapPromptSuggestion {
    readonly text: string;
    /** The task of the turn that produced it: the suggestion is offered only while that turn is the latest. */
    readonly taskId: string;
}

/** Longer predictions are dropped, not cut: a half sentence is not something the user was about to type. */
export const QAAP_PROMPT_SUGGESTION_MAX_LENGTH = 240;

/**
 * The text worth offering for a raw prediction, or `undefined`. Whitespace is collapsed to one line (the
 * composer shows it as a placeholder); a prediction without a letter or digit ("-", "…", which models send
 * when asked to stay silent) or longer than {@link QAAP_PROMPT_SUGGESTION_MAX_LENGTH} is not offered.
 */
export function offerableQaapPromptSuggestion(raw: unknown): string | undefined {
    if (typeof raw !== 'string') {
        return undefined;
    }
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text || text.length > QAAP_PROMPT_SUGGESTION_MAX_LENGTH || !/[\p{L}\p{N}]/u.test(text)) {
        return undefined;
    }
    // A delegated child's completion wakes its parent as user input; a prediction can imitate one.
    if (/^delegated task\b/i.test(text)) {
        return undefined;
    }
    return text;
}

/** The suggestion text of one Claude Code stream-json line (`{"type":"prompt_suggestion",…}`), if it is one. */
export function parseQaapClaudePromptSuggestionLine(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('"prompt_suggestion"')) {
        return undefined;
    }
    try {
        const record = JSON.parse(trimmed) as { type?: unknown; suggestion?: unknown };
        return record.type === 'prompt_suggestion' ? offerableQaapPromptSuggestion(record.suggestion) : undefined;
    } catch {
        return undefined;
    }
}

/** The parts of a conversation that decide whether its stored suggestion is still current. */
export interface QaapPromptSuggestionConversationView {
    readonly status: string;
    readonly paused?: boolean;
    readonly messages: ReadonlyArray<{ readonly role: string; readonly taskId?: string; readonly content?: string }>;
    readonly pendingUserMessages?: ReadonlyArray<unknown>;
    readonly delegation?: unknown;
    readonly promptSuggestion?: QaapPromptSuggestion;
}

/**
 * The suggestion to offer for `conv`: only while the turn that produced it is the latest user turn, no turn
 * runs and nothing is queued. A new message, retry, rewind or a newer turn therefore hides it without any
 * bookkeeping. A delegated child has no one typing, so it never offers one.
 */
export function currentQaapPromptSuggestion(conv: QaapPromptSuggestionConversationView): QaapPromptSuggestion | undefined {
    if (conv.status === 'streaming' || conv.paused || conv.delegation || conv.pendingUserMessages?.length) {
        return undefined;
    }
    const latest = latestUserMessage(conv.messages);
    if (latest?.taskId && conv.status === 'idle' && isQaapPlanCommand(latest.content)) {
        return { text: nls.localize('qaap/composer/carryOutPlan', 'Carry out the plan'), taskId: latest.taskId };
    }
    const suggestion = conv.promptSuggestion;
    return suggestion && latest?.taskId === suggestion.taskId ? suggestion : undefined;
}

function latestUserMessage(messages: QaapPromptSuggestionConversationView['messages']): QaapPromptSuggestionConversationView['messages'][number] | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role === 'user') {
            return message;
        }
    }
    return undefined;
}

/** `promptSuggestion` for a summary row: present only while {@link currentQaapPromptSuggestion} offers it. */
export function promptSuggestionSummaryField(conv: QaapPromptSuggestionConversationView): { promptSuggestion?: QaapPromptSuggestion } {
    const suggestion = currentQaapPromptSuggestion(conv);
    return suggestion ? { promptSuggestion: { text: suggestion.text, taskId: suggestion.taskId } } : {};
}
