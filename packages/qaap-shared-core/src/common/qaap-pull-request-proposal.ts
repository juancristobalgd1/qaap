// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/**
 * Control marker an agent puts on its own line at the end of a turn that changed files, to say what the pull request of the task
 * does: `@@QAAP:PR@@ <title> || <what changes and why>`. Written to be published; never shown in the chat.
 */
export const QAAP_AGENT_PULL_REQUEST_MARKER = '@@QAAP:PR@@';

const TITLE_LIMIT = 100;
const SUMMARY_LIMIT = 600;

export interface QaapPullRequestProposal {
    readonly title: string;
    readonly summary?: string;
}

interface ProposalMessage {
    readonly role: string;
    readonly content?: string;
    readonly traceEvents?: readonly QaapTranscriptTraceEventDTO[];
}

/** The proposal in what an agent wrote; the last one, and none inside a code block. */
export function parseQaapPullRequestProposal(text: string | undefined): QaapPullRequestProposal | undefined {
    if (!text?.includes(QAAP_AGENT_PULL_REQUEST_MARKER)) {
        return undefined;
    }
    let inFence = false;
    let found: QaapPullRequestProposal | undefined;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (/^(?:```|~~~)/.test(line)) {
            inFence = !inFence;
        } else if (!inFence && line.startsWith(QAAP_AGENT_PULL_REQUEST_MARKER)) {
            const [title, ...rest] = line.slice(QAAP_AGENT_PULL_REQUEST_MARKER.length).split('||').map(part => part.replace(/\s+/g, ' ').trim());
            // `<title>` is the placeholder of the instruction, repeated by a model that did not fill it in.
            if (title && !/^<.*>$/.test(title)) {
                const summary = rest.join(' ').trim();
                found = {
                    title: clip(title.replace(/^["'`]+|["'`.]+$/g, ''), TITLE_LIMIT),
                    ...(summary && !/^<.*>$/.test(summary) ? { summary: clip(summary, SUMMARY_LIMIT) } : {}),
                };
            }
        }
    }
    return found?.title ? found : undefined;
}

/** What the agent said last, over the turns of a conversation, that its pull request does. */
export function findQaapPullRequestProposal(messages: readonly ProposalMessage[]): QaapPullRequestProposal | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role !== 'agent') {
            continue;
        }
        const said = (message.traceEvents ?? []).flatMap(event => event.type === 'assistant_text' ? [event.content] : []).join('\n');
        const proposal = parseQaapPullRequestProposal(said) ?? parseQaapPullRequestProposal(message.content);
        if (proposal) {
            return proposal;
        }
    }
    return undefined;
}

function clip(text: string, limit: number): string {
    return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}
