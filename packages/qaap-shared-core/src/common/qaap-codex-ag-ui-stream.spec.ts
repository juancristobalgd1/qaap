// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapCodexAgUiStreamEmitter } from './qaap-codex-ag-ui-stream';

describe('QaapCodexAgUiStreamEmitter', () => {
    it('separates two consecutive agent_message items with a paragraph break', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push([
            '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Validación pasada."}}',
            '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Añadida la función sum."}}',
        ].join('\n') + '\n');
        const deltas = events.flatMap(event => event.type === 'TEXT_MESSAGE_CONTENT' ? [event.delta] : []);
        expect(deltas).to.deep.equal(['Validación pasada.', '\n\nAñadida la función sum.']);
    });

    it('keeps streamed msg text chunks concatenated without separators', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push([
            '{"msg":{"type":"text","content":"Hola "}}',
            '{"msg":{"type":"text","content":"mundo."}}',
        ].join('\n') + '\n');
        const deltas = events.flatMap(event => event.type === 'TEXT_MESSAGE_CONTENT' ? [event.delta] : []);
        expect(deltas).to.deep.equal(['Hola ', 'mundo.']);
    });

    it('maps agent_message and command_execution items to AG-UI events', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push([
            '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Done."}}',
            '{"type":"item.completed","item":{"id":"item_2","type":"command_execution","command":"npm test","output":"ok"}}',
        ].join('\n') + '\n');
        expect(events.some(event => event.type === 'TEXT_MESSAGE_START')).to.equal(true);
        expect(events.some(event => event.type === 'TEXT_MESSAGE_CONTENT' && event.delta === 'Done.')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_START' && event.toolCallId === 'item_2')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_RESULT' && event.toolCallId === 'item_2' && event.result === 'ok')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_END' && event.toolCallId === 'item_2')).to.equal(true);
    });

    it('maps command_execution aggregated_output to TOOL_CALL_RESULT (Codex ThreadItem)', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push(
            '{"type":"item.completed","item":{"id":"item_34","type":"command_execution","command":"pnpm run dev","status":"completed","exit_code":0,"aggregated_output":"VITE v6 ready\\n  ➜  Local: http://localhost:5173/"}}\n',
        );
        expect(events.some(event => event.type === 'TOOL_CALL_START' && event.toolCallId === 'item_34')).to.equal(true);
        expect(events.some(event =>
            event.type === 'TOOL_CALL_RESULT'
            && event.toolCallId === 'item_34'
            && typeof event.result === 'string'
            && event.result.includes('Local: http://localhost:5173/')
        )).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_END' && event.toolCallId === 'item_34')).to.equal(true);
    });

    it('names an MCP call mcp__<server>__<tool> and passes its result and error to TOOL_CALL events', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push([
            '{"type":"item.started","item":{"id":"item_3","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{"text":"hola"},"result":null,"error":null,"status":"in_progress"}}',
            '{"type":"item.completed","item":{"id":"item_3","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{"text":"hola"},"result":{"content":[{"type":"text","text":"{\\"echoed\\":\\"hola\\"}"}],"structured_content":null},"error":null,"status":"completed"}}',
            '{"type":"item.completed","item":{"id":"item_4","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{"text":"hola"},"result":null,"error":{"message":"tool failed"},"status":"failed"}}',
        ].join('\n') + '\n');
        expect(events.some(event => event.type === 'TOOL_CALL_START' && event.toolCallId === 'item_3' && event.toolCallName === 'mcp__echo__echo_it')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_ARGS' && event.toolCallId === 'item_3' && event.delta === '{"text":"hola"}')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_RESULT' && event.toolCallId === 'item_3' && event.result === '{"echoed":"hola"}')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_START' && event.toolCallId === 'item_4' && event.toolCallName === 'mcp__echo__echo_it')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_RESULT' && event.toolCallId === 'item_4' && event.result === 'tool failed')).to.equal(true);
    });

    it('leaves out the bare tool_call Codex 0.180 announces next to the call itself', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        expect(emitter.push('{"type":"item.started","item":{"id":"a","type":"tool_call","tool":"exec","status":"in_progress"}}\n{"type":"item.completed","item":{"id":"a","type":"tool_call","tool":"exec","status":"completed"}}\n')).to.deep.equal([]);
    });

    it('maps codex msg.text stream chunks to TEXT_MESSAGE events', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push('{"type":"message","msg":{"type":"text","content":"Hi"}}\n');
        expect(events.map(event => event.type)).to.deep.equal(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    });

    it('sends the patched paths of a file_change as the Edit tool args', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push(
            '{"type":"item.completed","item":{"id":"item_20","type":"file_change","status":"completed","changes":[{"path":"/repo/index.html","kind":"update"}]}}\n',
        );
        expect(events.some(event => event.type === 'TOOL_CALL_START' && event.toolCallId === 'item_20' && event.toolCallName === 'Edit')).to.equal(true);
        const args = events.find(event => event.type === 'TOOL_CALL_ARGS' && event.toolCallId === 'item_20');
        expect(args && 'delta' in args ? JSON.parse(String(args.delta)) : undefined).to.deep.equal({ type: 'file_change', path: '/repo/index.html', kind: 'update' });
    });
});

describe('QaapCodexAgUiStreamEmitter top-level failures', () => {
    it('emits RUN_ERROR for a top-level error event', () => {
        const emitter = new QaapCodexAgUiStreamEmitter();
        const events = emitter.push('{"type":"error","message":"Something broke"}\n');
        expect(events).to.deep.equal([{ type: 'RUN_ERROR', message: 'Something broke' }]);
    });
});
