// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { setConversationLimitResume, type QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isQaapHandoffMirror } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { activeQaapLimitResume, resolveQaapLimitResumeAt } from '@theia/qaap-shared-core/lib/common/qaap-limit-resume';

export const TRANSCRIPT_LIMIT_RESUME_CLASS = 'qaap-transcript-limit-resume';

/** "18:00" today, "25 Dec, 06:00" on another day. */
function formatWhen(at: number): string {
    const date = new Date(at);
    const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
    return date.toDateString() === new Date().toDateString()
        ? date.toLocaleTimeString([], time)
        : date.toLocaleString([], { day: 'numeric', month: 'short', ...time });
}

/**
 * The line of the failure card about waiting for the usage limit: that the task goes on by itself and when, with a way to stop
 * it, or the offer to wait. `undefined` when the latest turn did not end by a limit with a known reset time.
 */
export function createTranscriptLimitResumeRow(
    conv: QaapAgentConversationDTO | undefined,
    save: (id: string, enabled: boolean) => Promise<QaapAgentConversationDTO> = setConversationLimitResume,
): HTMLElement | undefined {
    const possible = conv && resolveQaapLimitResumeAt(conv);
    if (!conv || !possible || isQaapHandoffMirror(conv.handoff)) {
        return undefined;
    }
    const row = document.createElement('div');
    row.className = TRANSCRIPT_LIMIT_RESUME_CLASS;
    const text = document.createElement('span');
    text.setAttribute('role', 'status');
    const button = document.createElement('button');
    button.type = 'button';
    row.append(text, button);
    let at = activeQaapLimitResume(conv)?.at;
    const paint = (): void => {
        text.textContent = at !== undefined
            ? nls.localize('qaap/transcript/limitResumeOn', 'Continues by itself: {0}.', formatWhen(at))
            : nls.localize('qaap/transcript/limitResumeOff', 'It can continue by itself: {0}.', formatWhen(possible.at));
        button.textContent = at !== undefined
            ? nls.localize('qaap/transcript/limitResumeStop', 'Do not continue')
            : nls.localize('qaap/transcript/limitResumeStart', 'Continue then');
    };
    button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        button.disabled = true;
        save(conv.id, at === undefined).then(next => {
            at = activeQaapLimitResume(next)?.at;
            paint();
        }, error => {
            text.textContent = error instanceof Error ? error.message : String(error);
        }).finally(() => { button.disabled = false; });
    });
    paint();
    return row;
}
