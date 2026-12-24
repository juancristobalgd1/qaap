// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { parseQaapAgentHelperReport } from './qaap-agent-helper-report';
import { parseQaapAgentThreadReport, type QaapAgentThreadState } from './qaap-agent-threads-protocol';

/** One conversation a report tells of. */
export interface QaapReportMessageEntry {
    readonly conversationId: string;
    readonly title: string;
    readonly state: QaapAgentThreadState;
    /** The project a thread works in; a subagent has none. */
    readonly project?: string;
}

const SUBAGENT_STATE: Readonly<Record<string, QaapAgentThreadState>> = {
    'completed': 'finished', 'blocked': 'needs-you', 'failed': 'failed', 'cancelled': 'stopped',
};

export function qaapThreadStateLabel(state: QaapAgentThreadState): string {
    switch (state) {
        case 'finished': return nls.localize('qaap/threads/finished', 'Finished');
        case 'needs-you': return nls.localize('qaap/threads/needsYou', 'Needs you');
        case 'failed': return nls.localize('qaap/threads/failed', 'Failed');
        case 'stopped': return nls.localize('qaap/threads/stopped', 'Stopped');
        case 'working': return nls.localize('qaap/threads/working', 'Working');
        default: return nls.localize('qaap/threads/idle', 'Idle');
    }
}

/**
 * What a message tells of, when Qaaq wrote it for the agent to say that threads or subagents of the chat ended. It has the role
 * of the user because it starts a turn, and nobody typed it. `undefined` for any other message.
 */
export function parseQaapReportMessage(content: string | undefined): QaapReportMessageEntry[] | undefined {
    if (!content?.startsWith('[qaaq] ')) {
        return undefined;
    }
    return parseQaapAgentThreadReport(content)?.map(({ threadId, title, state, project }) => ({ conversationId: threadId, title, state, project }))
        ?? parseQaapAgentHelperReport(content)?.map(({ helperId, title, state }) => ({ conversationId: helperId, title, state: SUBAGENT_STATE[state] ?? 'working' }));
}

/** Such a message in a few words, for a preview or a copy: `Login: Finished, Colours: Failed`. */
export function describeQaapReportMessage(content: string | undefined): string | undefined {
    return parseQaapReportMessage(content)?.map(entry => `${entry.title}: ${qaapThreadStateLabel(entry.state)}`).join(', ');
}
