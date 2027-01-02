// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    applyQaapAgUiEventToReducer,
    buildAgentMessageFromQaapAgUiReducer,
    createQaapAgUiTraceReducer,
    type QaapAgUiEvent,
} from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';
import {
    applyAgentMessageWireDelta,
    computeAgentMessageWireDelta,
    toAgentMessageWireSnapshot,
    type QaapAgentMessageWireSnapshot,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import type { QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { coalesceAdjacentAgUiAppendEvents } from './qaap-agent-conversation-store-timeline2';

describe('coalesceAdjacentAgUiAppendEvents', () => {
    it('returns the same array when no adjacent append events can be coalesced', () => {
        const single: QaapAgUiEvent[] = [{ type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: 'a' }];
        expect(coalesceAdjacentAgUiAppendEvents(single)).to.equal(single);

        const distinct: QaapAgUiEvent[] = [
            { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'Write' },
            { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: 'a' },
            { type: 'TOOL_CALL_END', toolCallId: 't1' },
        ];
        expect(coalesceAdjacentAgUiAppendEvents(distinct)).to.equal(distinct);
    });

    it('coalesces consecutive same-id append deltas while preserving all start/end/result/id boundaries', () => {
        const events: QaapAgUiEvent[] = [
            { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'Write' },
            { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"a":' },
            { type: 'TOOL_CALL_ARGS', tool_call_id: 't1', args: '1,' },
            { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '"b":2}' },
            { type: 'TOOL_CALL_ARGS', toolCallId: 't2', delta: 'other' },
            { type: 'TOOL_CALL_RESULT', toolCallId: 't1', result: 'ok' },
            { type: 'TEXT_MESSAGE_START', messageId: 'm1' },
            { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'Hello' },
            { type: 'TEXT_MESSAGE_CONTENT', message_id: 'm1', content: ' ' },
            { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'world' },
            { type: 'TEXT_MESSAGE_END', messageId: 'm1' },
            { type: 'REASONING_START', messageId: 'r1' },
            { type: 'REASONING_MESSAGE_CONTENT', messageId: 'r1', delta: 'step 1' },
            { type: 'REASONING_MESSAGE_CHUNK', message_id: 'r1', content: ' -> step 2' },
            { type: 'REASONING_END', messageId: 'r1' },
        ];

        const coalesced = coalesceAdjacentAgUiAppendEvents(events);
        expect(coalesced).to.deep.equal([
            { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'Write' },
            { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"a":1,"b":2}' },
            { type: 'TOOL_CALL_ARGS', toolCallId: 't2', delta: 'other' },
            { type: 'TOOL_CALL_RESULT', toolCallId: 't1', result: 'ok' },
            { type: 'TEXT_MESSAGE_START', messageId: 'm1' },
            { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'Hello world' },
            { type: 'TEXT_MESSAGE_END', messageId: 'm1' },
            { type: 'REASONING_START', messageId: 'r1' },
            { type: 'REASONING_MESSAGE_CONTENT', messageId: 'r1', delta: 'step 1 -> step 2' },
            { type: 'REASONING_END', messageId: 'r1' },
        ]);

        // Verify exact final message and client wire-delta equivalence between raw and coalesced streams.
        const replay = (stream: readonly QaapAgUiEvent[]): { readonly server: QaapAgentMessageDTO; readonly client: QaapAgentMessageDTO | undefined } => {
            let reducer = createQaapAgUiTraceReducer('a1');
            let prevSnap: QaapAgentMessageWireSnapshot | undefined;
            let client: QaapAgentMessageDTO | undefined;
            for (const event of stream) {
                reducer = applyQaapAgUiEventToReducer(reducer, event);
                const msg = buildAgentMessageFromQaapAgUiReducer(reducer, 1);
                const nextSnap = toAgentMessageWireSnapshot(msg);
                const delta = computeAgentMessageWireDelta(prevSnap, nextSnap, 'claude');
                if (delta.kind === 'message_start' || delta.kind === 'replace') {
                    client = structuredClone(delta.message);
                } else if (delta.kind !== 'noop' && client) {
                    client = applyAgentMessageWireDelta({ messages: [client] }, delta);
                }
                prevSnap = nextSnap;
            }
            return { server: buildAgentMessageFromQaapAgUiReducer(reducer, 1), client };
        };

        const rawResult = replay(events);
        const coalescedResult = replay(coalesced);
        expect(coalescedResult.server).to.deep.equal(rawResult.server);
        expect(coalescedResult.client?.traceEvents).to.deep.equal(rawResult.client?.traceEvents);
    });
});
