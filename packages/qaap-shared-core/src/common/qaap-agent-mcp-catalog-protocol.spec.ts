// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapAgentMcpCatalogToolCall,
    resolveQaapAgentMcpDispatchedToolName,
    unwrapQaapDispatchedToolRecord,
    unwrapQaapTranscriptDispatchCall,
} from './qaap-agent-mcp-catalog-protocol';
import { QaapDispatchUnwrappingStreamAccumulator, unwrapQaapDispatchedToolSegments, type QaapAgentStreamAccumulator } from './qaap-cli-transcript-stream';
import { applyQaapAgUiEventToReducer, createQaapAgUiTraceReducer } from './qaap-ag-ui-transcript-adapter';
import type { QaapAgentMessageSegment } from './qaap-qaiq-stream';

const SERVER = 'qaaq_0123456789abcdef';
const OTHER = 'qaaq_fedcba9876543210';

describe('qaap-agent-mcp-catalog-protocol', () => {

    it('recognizes the catalog tool of exactly the task server, in every harness spelling', () => {
        for (const name of [`mcp__${SERVER}__qaaq_tools`, `mcp_${SERVER}_qaaq_tools`, `${SERVER}_qaaq_tools`, `${SERVER}-qaaq_tools`, `${SERVER}/qaaq_tools`]) {
            expect(isQaapAgentMcpCatalogToolCall(name, SERVER), name).to.equal(true);
        }
        expect(isQaapAgentMcpCatalogToolCall(`mcp__${OTHER}__qaaq_tools`, SERVER)).to.equal(false);
        expect(isQaapAgentMcpCatalogToolCall('qaaq_tools', SERVER)).to.equal(false);
        expect(isQaapAgentMcpCatalogToolCall(`mcp__${SERVER}__qaaq_tools`, 'qaaq')).to.equal(false);
    });

    it('resolves a dispatched call to the direct call it stands for, for the task server only', () => {
        expect(resolveQaapAgentMcpDispatchedToolName(`mcp__${SERVER}__qaaq_call`, { tool: 'preview_start', arguments: {} }, SERVER))
            .to.equal(`mcp__${SERVER}__preview_start`);
        expect(resolveQaapAgentMcpDispatchedToolName(`${SERVER}_qaaq_call`, { tool: 'office_read' }, SERVER)).to.equal(`${SERVER}_office_read`);
        expect(resolveQaapAgentMcpDispatchedToolName(`mcp__${OTHER}__qaaq_call`, { tool: 'preview_start' }, SERVER)).to.equal(undefined);
        expect(resolveQaapAgentMcpDispatchedToolName(`mcp__${SERVER}__preview_start`, { tool: 'preview_start' }, SERVER)).to.equal(undefined);
    });

    it('refuses malformed or recursive dispatcher targets', () => {
        for (const tool of ['qaaq_call', 'qaaq_tools', '', '../x', 'a b', 5, undefined, 'x'.repeat(65)]) {
            expect(resolveQaapAgentMcpDispatchedToolName(`mcp__${SERVER}__qaaq_call`, { tool }, SERVER), String(tool)).to.equal(undefined);
        }
        expect(resolveQaapAgentMcpDispatchedToolName(`mcp__${SERVER}__qaaq_call`, ['preview_start'], SERVER)).to.equal(undefined);
    });

    it('shows a complete dispatcher call as the tool it ran (display only)', () => {
        expect(unwrapQaapTranscriptDispatchCall(`mcp__${SERVER}__qaaq_call`, JSON.stringify({ tool: 'preview_flow', arguments: { steps: [{ op: 'goto' }] } })))
            .to.deep.equal({ name: `mcp__${SERVER}__preview_flow`, args: JSON.stringify({ steps: [{ op: 'goto' }] }) });
        expect(unwrapQaapTranscriptDispatchCall('qaaq_call', '{"tool":"office_read"}')).to.deep.equal({ name: 'office_read', args: '{}' });
        expect(unwrapQaapTranscriptDispatchCall(`mcp__${SERVER}__qaaq_call`, '{"tool":"office_re')).to.equal(undefined);
        expect(unwrapQaapTranscriptDispatchCall('Bash', '{"tool":"office_read"}')).to.equal(undefined);
        const record = { name: 'Bash', args: '{}' };
        expect(unwrapQaapDispatchedToolRecord(record)).to.equal(record);
    });

    it('unwraps finished tool segments, leaves running ones and everything else untouched', () => {
        const segments: QaapAgentMessageSegment[] = [
            { type: 'text', content: 'hi' },
            { type: 'tool', toolUseId: '1', name: `${SERVER}_qaaq_call`, args: '{"tool":"terminal_list","arguments":{}}', finished: true, result: '[]' },
            { type: 'tool', toolUseId: '2', name: `${SERVER}_qaaq_call`, args: '{"tool":"terminal_li', finished: false },
        ];
        const out = unwrapQaapDispatchedToolSegments(segments);
        expect(out[1]).to.include({ name: `${SERVER}_terminal_list`, args: '{}', result: '[]' });
        expect(out[2]).to.equal(segments[2]);
        const plain = [segments[0]];
        expect(unwrapQaapDispatchedToolSegments(plain)).to.equal(plain);
    });

    it('decorates a stream accumulator without changing anything else', () => {
        const segment: QaapAgentMessageSegment = { type: 'tool', toolUseId: '1', name: 'qaaq_call', args: '{"tool":"office_state"}', finished: true };
        const inner: QaapAgentStreamAccumulator = {
            push: () => [segment],
            getSegments: () => [segment],
            getDisplayText: () => 'text',
            getTraceEvents: () => [{ type: 'tool_call', id: '1', name: 'qaaq_call', args: '{"tool":"office_state"}', status: 'completed' }],
        };
        const decorated = new QaapDispatchUnwrappingStreamAccumulator(inner);
        expect(decorated.getSegments()[0]).to.include({ name: 'office_state' });
        expect(decorated.push('x')[0]).to.include({ name: 'office_state' });
        expect(decorated.getTraceEvents()[0]).to.include({ name: 'office_state', args: '{}' });
        expect(decorated.getDisplayText()).to.equal('text');
        expect(decorated.getTurnUsage).to.equal(undefined);
    });

    it('the AG-UI reducer shows a dispatcher call as its tool once the call completes', () => {
        let state = createQaapAgUiTraceReducer('m1');
        state = applyQaapAgUiEventToReducer(state, { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: `mcp__${SERVER}__qaaq_call` });
        state = applyQaapAgUiEventToReducer(state, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"tool":"preview_start",' });
        expect(state.traceEvents[0]).to.include({ name: `mcp__${SERVER}__qaaq_call` });
        state = applyQaapAgUiEventToReducer(state, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '"arguments":{"script":"dev"}}' });
        state = applyQaapAgUiEventToReducer(state, { type: 'TOOL_CALL_RESULT', toolCallId: 't1', result: '{"status":"ready"}' });
        expect(state.traceEvents[0]).to.include({ name: `mcp__${SERVER}__preview_start`, args: '{"script":"dev"}', result: '{"status":"ready"}' });
    });
});
