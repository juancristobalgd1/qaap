// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { conversationToSummary, type QaapAgentConversationDTO, type QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import { appendRunningGitActionToTranscriptExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';

disableImportJSDOM();

function streamingConversation(): QaapAgentConversationDTO {
    return {
        id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Task', status: 'streaming',
        createdAt: 1, updatedAt: 1000, messageCount: 2,
        messages: [
            { id: 'u1', role: 'user', content: 'go', createdAt: 1 },
            { id: 'a1', role: 'agent', content: 'working', createdAt: 2, runUserMessageId: 'u1' },
        ],
    } as unknown as QaapAgentConversationDTO;
}

/** The summary carries the DTO's own status here: the status derived from the messages is not the point of these tests. */
function summaryOf(conv: QaapAgentConversationDTO): QaapAgentConversationSummaryDTO {
    return { ...conversationToSummary(conv), status: conv.status };
}

describe('mobile-projects-transcript-sticky-composer-ui-timeline optimistic clock', () => {
    let savedNow: typeof Date.now;

    beforeEach(() => {
        savedNow = Date.now;
    });

    afterEach(() => {
        Date.now = savedNow;
    });

    it('a Git action during a streaming turn keeps the server clock, so the server idle still closes the turn', () => {
        const store = new QaapThreadStore();
        const conv = streamingConversation();
        store.upsertSummary(summaryOf(conv));
        Date.now = () => 1000 + 5 * 60_000;

        const ctx = {
            pendingGitActionMessageId: undefined,
            buildGitActionMetadata: () => ({ kind: 'commit', status: 'running' }),
            applyGitActionTranscriptConversation: (_summary: unknown, next: QaapAgentConversationDTO) => {
                store.upsertSummary(summaryOf(next));
            },
            host: { transcriptLastConv: conv },
        } as never;
        appendRunningGitActionToTranscriptExtracted(ctx, summaryOf(conv), {} as never);
        store.upsertSummary({ ...summaryOf(conv), status: 'idle', updatedAt: 1001, messageCount: 3 });

        expect(store.findSummaryById('conv-1')?.status).to.equal('idle');
    });
});
