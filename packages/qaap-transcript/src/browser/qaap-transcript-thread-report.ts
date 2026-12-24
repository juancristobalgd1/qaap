// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { createTranscriptWorkOutput } from './qaap-transcript-work-output';
import type { QaapAgentThreadState } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { parseQaapReportMessage, qaapThreadStateLabel } from '@theia/qaap-shared-core/lib/common/qaap-report-message';
import { QAAP_NAVIGATE_TO_CONVERSATION_EVENT } from '@theia/qaap-shared-core/lib/browser/qaap-turn-settle-notifier';

const STATE_ICON: Readonly<Record<QaapAgentThreadState, string>> = {
    'finished': 'codicon-pass', 'needs-you': 'codicon-question', 'failed': 'codicon-error', 'stopped': 'codicon-circle-slash',
    'working': 'codicon-sync codicon-modifier-spin', 'idle': 'codicon-circle-large-outline',
};

export interface QaapTranscriptWorkRow {
    readonly title: string;
    /** The project of a thread, or what it is. */
    readonly from: string;
    readonly state: QaapAgentThreadState;
    /** Says more than the state does, in its place. */
    readonly stateText?: string;
    /** Lines it changed so far. */
    readonly added?: number;
    readonly removed?: number;
    /** The pull request of its work, by number and with its state when it is not open any more. */
    readonly pullRequest?: string;
    readonly hint: string;
    readonly onOpen: () => void;
    /** Its conversation: the row then opens in place what its agent answered, and a button beside it opens the conversation. */
    readonly output?: { readonly conversationId: string; readonly place: string; readonly renderMarkdown: (host: HTMLElement, markdown: string) => void };
}

/** One line for work another agent does for this chat: what it is, how it goes, and the way to it. */
export function createTranscriptWorkRow(work: QaapTranscriptWorkRow): HTMLElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `qaap-transcript-thread-report-row theia-mod-${work.state}`;
    const icon = document.createElement('span');
    icon.className = `codicon ${STATE_ICON[work.state]}`;
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'qaap-transcript-thread-report-title';
    title.textContent = work.title;
    const detail = document.createElement('span');
    detail.className = 'qaap-transcript-thread-report-detail';
    detail.textContent = `${work.from} · ${work.stateText ?? qaapThreadStateLabel(work.state)}`;
    row.append(icon, title, detail);
    if (work.added) {
        row.append(createResult('theia-qaap-diff-stats-added', `+${work.added}`));
    }
    if (work.removed) {
        row.append(createResult('theia-qaap-diff-stats-removed', `−${work.removed}`));
    }
    if (work.pullRequest) {
        row.append(createResult('qaap-transcript-thread-report-pr', work.pullRequest));
    }
    if (work.output) {
        const chevron = document.createElement('span');
        chevron.className = 'codicon codicon-chevron-down qaap-work-output-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        row.append(chevron);
        return createTranscriptWorkOutput(row, { ...work.output, onOpen: work.onOpen });
    }
    row.title = work.hint;
    row.addEventListener('click', work.onOpen);
    return row;
}

function createResult(className: string, text: string): HTMLElement {
    const result = document.createElement('span');
    result.className = `qaap-transcript-thread-report-result ${className}`;
    result.textContent = text;
    return result;
}

export function openConversation(conversationId: string): void {
    window.dispatchEvent(new CustomEvent(QAAP_NAVIGATE_TO_CONVERSATION_EVENT, { detail: { conversationId } }));
}

/**
 * The message that tells a chat its threads or its helpers ended is written by Qaaq for the agent, not by the user: it is
 * drawn as one line per conversation that opens it, not as a bubble of the user. `undefined` for any other message.
 */
export function createTranscriptThreadReport(
    content: string, renderMarkdown?: (host: HTMLElement, markdown: string) => void,
): HTMLElement | undefined {
    const threads = parseQaapReportMessage(content)?.map(({ conversationId, title, state, project }) => ({
        id: conversationId, title, state,
        from: project ?? nls.localize('qaap/threads/helper', 'Subagent'),
        hint: project ? nls.localize('qaap/threads/open', 'Open the thread') : nls.localize('qaap/threads/openHelper', 'Open the subagent'),
    }));
    if (!threads) {
        return undefined;
    }
    const list = document.createElement('div');
    list.className = 'qaap-transcript-thread-report';
    for (const thread of threads) {
        const { id } = thread;
        list.append(createTranscriptWorkRow({
            ...thread, onOpen: () => openConversation(id),
            ...(renderMarkdown ? { output: { conversationId: id, place: 'report', renderMarkdown } } : {}),
        }));
    }
    return list;
}
