// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveTranscriptStreamingActivityFromSegments } from './qaap-transcript-streaming-activity';
import { overlayPendingStopOnConversation } from './qaap-transcript-stop-overlay';

/**
 * A turn on a linked computer grows in three pushes of the live copy (`message` / `message_delta` events): an empty agent
 * row, then text, then a tool row. Each push must repaint the status line from the segments it carries, and the finished
 * turn must not show "Turn cancelled" when no Stop was pending.
 */
describe('a turn on a linked computer grows in three pushes', () => {

    const TEXT = { type: 'text', content: 'Reading the repository layout.' } as never;
    const TOOL = { type: 'tool', name: 'read_file', status: 'running' } as never;

    function conversation(status: 'streaming' | 'idle', segments: readonly unknown[], runActive: boolean): QaapAgentConversationDTO {
        return {
            id: 'c1',
            status,
            messages: [
                { id: 'u1', role: 'user', content: 'Explain the layout', createdAt: 1 },
                { id: 'a1', role: 'agent', content: '', createdAt: 2, runActive: runActive || undefined, segments } as never,
            ],
        } as unknown as QaapAgentConversationDTO;
    }

    function agentSegments(conv: QaapAgentConversationDTO): readonly unknown[] {
        return (conv.messages[1] as unknown as { segments: readonly unknown[] }).segments;
    }

    it('repaints the status line on each push: starting, then writing, then working', () => {
        const first = conversation('streaming', [], true);
        expect(resolveTranscriptStreamingActivityFromSegments(agentSegments(first) as never).title).to.equal('Starting the agent');

        const second = conversation('streaming', [TEXT], true);
        const secondView = resolveTranscriptStreamingActivityFromSegments(agentSegments(second) as never);
        expect(secondView.kind).to.equal('writing');
        expect(secondView.title).to.not.equal('Starting the agent');

        const third = conversation('streaming', [TEXT, TOOL], true);
        // The running tool names the activity: the label of a read, not the generic "Starting" or "Preparing" text.
        expect(resolveTranscriptStreamingActivityFromSegments(agentSegments(third) as never).title).to.equal('read file');
    });

    it('a finished turn with no Stop pending keeps its content and shows no "Turn cancelled" trace', () => {
        const finished = conversation('idle', [TEXT, TOOL], false);
        const shown = overlayPendingStopOnConversation(finished);
        expect(shown).to.equal(finished);
        const agent = shown.messages[1] as unknown as { content: string; trace?: unknown; runActive?: boolean };
        expect(agent.runActive).to.equal(undefined);
        expect(JSON.stringify(shown)).to.not.contain('run_cancelled');
    });

    it('a Stop still pending during a streaming push shows the stopped state, and the finished turn does not keep it', () => {
        const streamingFrame = conversation('streaming', [TEXT], true);
        const stoppedView = overlayPendingStopOnConversation(streamingFrame);
        expect(stoppedView.status).to.equal('idle');
        expect(JSON.stringify(stoppedView)).to.contain('run_cancelled');
        // The server's own finished copy (no Stop pending any more) is shown as it is, without the local trace.
        const finished = conversation('idle', [TEXT], false);
        expect(JSON.stringify(overlayPendingStopOnConversation(finished))).to.not.contain('run_cancelled');
    });
});
