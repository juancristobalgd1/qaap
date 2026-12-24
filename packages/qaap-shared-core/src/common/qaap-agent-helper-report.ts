// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The message that tells a task its helpers (`qaaq_delegate`) ended is written by Qaaq for the agent. The service writes the
 * lines below and the transcript reads them back, to draw a short note instead of a message of the user.
 */
export const QAAP_AGENT_HELPER_REPORT_PREFIX = '[qaaq] Delegated tasks finished while you were not waiting for them.';

export interface QaapAgentHelperReportEntry {
    readonly helperId: string;
    readonly title: string;
    /** `queued`, `running`, `completed`, `blocked`, `failed` or `cancelled`. */
    readonly state: string;
}

/** The line of one helper in the list that opens the message. */
export function formatQaapAgentHelperReportLine(entry: QaapAgentHelperReportEntry): string {
    return `- ${entry.helperId} "${entry.title}": ${entry.state}`;
}

/** The heading over what one helper wrote. */
export function formatQaapAgentHelperReportHeading(entry: Pick<QaapAgentHelperReportEntry, 'helperId' | 'state'>): string {
    return `### ${entry.helperId}: ${entry.state}`;
}

/**
 * The helpers the message brings a report of, or `undefined` for any other message. The list names every helper of the task, so
 * the headings say which ones are news. What a helper wrote (inside the wrapper) is never read.
 */
export function parseQaapAgentHelperReport(message: string): QaapAgentHelperReportEntry[] | undefined {
    if (!message.startsWith(QAAP_AGENT_HELPER_REPORT_PREFIX)) {
        return undefined;
    }
    const own = message.replace(/<untrusted-child-report>[\s\S]*?<\/untrusted-child-report>/g, '');
    const reported = new Set([...own.matchAll(/^### ([A-Za-z0-9_-]+): [a-z]+$/gm)].map(match => match[1]));
    const entries = [...own.matchAll(/^- ([A-Za-z0-9_-]+) "(.*)": (queued|running|completed|blocked|failed|cancelled)(?:,| \(|$)/gm)]
        .map(([, helperId, title, state]) => ({ helperId, title, state }))
        .filter(entry => reported.has(entry.helperId));
    return entries.length > 0 ? entries : undefined;
}
