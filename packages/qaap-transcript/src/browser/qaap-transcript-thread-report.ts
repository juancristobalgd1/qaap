// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { parseQaapAgentHelperReport } from '@theia/qaap-shared-core/lib/common/qaap-agent-helper-report';
import { parseQaapAgentThreadReport, type QaapAgentThreadState } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { QAAP_NAVIGATE_TO_CONVERSATION_EVENT } from '@theia/qaap-shared-core/lib/browser/qaap-turn-settle-notifier';

const STATE_ICON: Readonly<Record<QaapAgentThreadState, string>> = {
    'finished': 'codicon-pass', 'needs-you': 'codicon-question', 'failed': 'codicon-error', 'stopped': 'codicon-circle-slash',
    'working': 'codicon-sync codicon-modifier-spin', 'idle': 'codicon-circle-large-outline',
};

const HELPER_STATE: Readonly<Record<string, QaapAgentThreadState>> = {
    'completed': 'finished', 'blocked': 'needs-you', 'failed': 'failed', 'cancelled': 'stopped',
};

function stateLabel(state: QaapAgentThreadState): string {
    switch (state) {
        case 'finished': return nls.localize('qaap/threads/finished', 'Finished');
        case 'needs-you': return nls.localize('qaap/threads/needsYou', 'Needs you');
        case 'failed': return nls.localize('qaap/threads/failed', 'Failed');
        case 'stopped': return nls.localize('qaap/threads/stopped', 'Stopped');
        case 'working': return nls.localize('qaap/threads/working', 'Working');
        default: return nls.localize('qaap/threads/idle', 'Idle');
    }
}

export interface QaapTranscriptWorkRow {
    readonly title: string;
    /** The project of a thread, or what it is. */
    readonly from: string;
    readonly state: QaapAgentThreadState;
    /** Says more than the state does, in its place. */
    readonly stateText?: string;
    readonly hint: string;
    readonly onOpen: () => void;
}

/** One line for work another agent does for this chat: what it is, how it goes, and the way to it. */
export function createTranscriptWorkRow(work: QaapTranscriptWorkRow): HTMLElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `qaap-transcript-thread-report-row theia-mod-${work.state}`;
    row.title = work.hint;
    const icon = document.createElement('span');
    icon.className = `codicon ${STATE_ICON[work.state]}`;
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'qaap-transcript-thread-report-title';
    title.textContent = work.title;
    const detail = document.createElement('span');
    detail.className = 'qaap-transcript-thread-report-detail';
    detail.textContent = `${work.from} · ${work.stateText ?? stateLabel(work.state)}`;
    row.append(icon, title, detail);
    row.addEventListener('click', work.onOpen);
    return row;
}

export function openConversation(conversationId: string): void {
    window.dispatchEvent(new CustomEvent(QAAP_NAVIGATE_TO_CONVERSATION_EVENT, { detail: { conversationId } }));
}

/**
 * The message that tells a chat its threads or its helpers ended is written by Qaaq for the agent, not by the user: it is
 * drawn as one line per conversation that opens it, not as a bubble of the user. `undefined` for any other message.
 */
export function createTranscriptThreadReport(content: string): HTMLElement | undefined {
    const threads = parseQaapAgentThreadReport(content)?.map(({ threadId, title, state, project }) => ({
        id: threadId, title, state, from: project, hint: nls.localize('qaap/threads/open', 'Open the thread'),
    })) ?? parseQaapAgentHelperReport(content)?.map(({ helperId, title, state }) => ({
        id: helperId, title, state: HELPER_STATE[state] ?? 'working',
        from: nls.localize('qaap/threads/helper', 'Subagent'), hint: nls.localize('qaap/threads/openHelper', 'Open the subagent'),
    }));
    if (!threads) {
        return undefined;
    }
    const list = document.createElement('div');
    list.className = 'qaap-transcript-thread-report';
    for (const thread of threads) {
        const { id } = thread;
        list.append(createTranscriptWorkRow({ ...thread, onOpen: () => openConversation(id) }));
    }
    return list;
}
