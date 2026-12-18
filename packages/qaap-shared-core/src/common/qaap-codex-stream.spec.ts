// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { joinCodexMessageItemText, QaapCodexStreamAccumulator } from './qaap-codex-stream';

describe('joinCodexMessageItemText', () => {
    it('keeps the text as-is when no text run precedes it', () => {
        expect(joinCodexMessageItemText(undefined, 'Hola.')).to.equal('Hola.');
        expect(joinCodexMessageItemText({ type: 'tool' }, 'Hola.')).to.equal('Hola.');
    });

    it('separates a message from a preceding text run with a paragraph break', () => {
        expect(joinCodexMessageItemText({ type: 'text' }, 'Añadida la función sum.')).to.equal('\n\nAñadida la función sum.');
    });
});

describe('QaapCodexStreamAccumulator', () => {
    it('separates two consecutive agent_message items with a paragraph break', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push([
            '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Validación pasada, solicitados."}}',
            '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Añadida la función sum."}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            { type: 'text', content: 'Validación pasada, solicitados.\n\nAñadida la función sum.' },
        ]);
    });

    it('concatenates streamed msg text chunks without inserting separators', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push([
            '{"msg":{"type":"text","content":"Hola "}}',
            '{"msg":{"type":"text","content":"mundo."}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([{ type: 'text', content: 'Hola mundo.' }]);
    });

    it('parses codex exec --json agent_message and command_execution items', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push([
            '{"type":"thread.started","thread_id":"t1"}',
            '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Done."}}',
            '{"type":"item.completed","item":{"id":"item_2","type":"command_execution","command":"npm test","output":"ok"}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            { type: 'text', content: 'Done.' },
            {
                type: 'tool',
                toolUseId: 'item_2',
                name: 'Bash',
                args: '{"command":"npm test"}',
                finished: true,
                result: 'ok',
            },
        ]);
    });

    it('maps command_execution aggregated_output into the tool segment result', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push(
            '{"type":"item.completed","item":{"id":"item_34","type":"command_execution","command":"pnpm run dev","status":"completed","exit_code":0,"aggregated_output":"ready on :5173\\n"}}\n',
        );
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'item_34',
                name: 'Bash',
                args: '{"command":"pnpm run dev"}',
                finished: true,
                result: 'ready on :5173',
            },
        ]);
    });

    it('captures real turn usage and separates cached input', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"turn.completed","usage":{"input_tokens":1200,"cached_input_tokens":800,"output_tokens":75}}\n');
        expect(acc.getTurnUsage()).to.deep.equal({
            inputTokens: 400,
            outputTokens: 75,
            cacheReadInputTokens: 800,
        });
    });

    it('tracks nested subagent tools via collab_tool_call spawn_agent', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push([
            '{"type":"item.completed","item":{"id":"agent-1","type":"collab_tool_call","tool":"spawn_agent","prompt":"Review auth"}}',
            '{"type":"item.completed","item":{"id":"read-1","type":"command_execution","command":"cat auth.ts","output":"ok","parent_tool_use_id":"agent-1"}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'agent-1',
                name: 'Agent',
                args: '{"type":"collab_tool_call"}',
                finished: true,
            },
            {
                type: 'tool',
                toolUseId: 'read-1',
                name: 'Bash',
                args: '{"command":"cat auth.ts"}',
                finished: true,
                result: 'ok',
                parentToolUseId: 'agent-1',
            },
        ]);
    });

    it('keeps the files a file_change patched, so the chat can list them', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push([
            '{"type":"item.completed","item":{"id":"item_20","type":"file_change","status":"completed","changes":[{"path":"/repo/index.html","kind":"update"}]}}',
            '{"type":"item.completed","item":{"id":"item_21","type":"file_change","status":"completed","changes":[{"path":"/repo/a.ts","kind":"add"},{"path":"/repo/b.ts","kind":"update"}]}}',
            '{"type":"item.completed","item":{"id":"item_22","type":"file_change","status":"completed"}}',
        ].join('\n') + '\n');
        const args = acc.getSegments().map(segment => segment.type === 'tool' ? { name: segment.name, args: JSON.parse(segment.args) } : undefined);
        expect(args).to.deep.equal([
            { name: 'Edit', args: { type: 'file_change', path: '/repo/index.html', kind: 'update' } },
            { name: 'Edit', args: { type: 'file_change', changes: [{ path: '/repo/a.ts', kind: 'add' }, { path: '/repo/b.ts', kind: 'update' }] } },
            { name: 'Edit', args: { type: 'file_change' } },
        ]);
    });
});

describe('QaapCodexStreamAccumulator MCP tool calls', () => {
    const started = '{"type":"item.started","item":{"id":"item_3","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{"text":"hola"},"result":null,"error":null,"status":"in_progress"}}';
    const completed = '{"type":"item.completed","item":{"id":"item_3","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{"text":"hola"},"result":{"content":[{"type":"text","text":"{\\"echoed\\":\\"hola\\"}"}],"structured_content":null},"error":null,"status":"completed"}}';

    it('names a started MCP call mcp__<server>__<tool> with its JSON arguments', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push(started + '\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'item_3',
                name: 'mcp__echo__echo_it',
                args: '{"text":"hola"}',
                finished: false,
            },
        ]);
    });

    it('keeps the text of a completed MCP call result on the same segment', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push([started, completed].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'item_3',
                name: 'mcp__echo__echo_it',
                args: '{"text":"hola"}',
                finished: true,
                result: '{"echoed":"hola"}',
            },
        ]);
    });

    it('marks a failed MCP call as an error and carries its message', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"item.completed","item":{"id":"item_4","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{"text":"hola"},"result":null,"error":{"message":"tool failed"},"status":"failed"}}\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'item_4',
                name: 'mcp__echo__echo_it',
                args: '{"text":"hola"}',
                finished: true,
                result: 'tool failed',
                error: true,
            },
        ]);
    });

    it('falls back to structured content when the MCP result has no text', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"item.completed","item":{"id":"item_5","type":"mcp_tool_call","server":"echo","tool":"echo_it","arguments":{},"result":{"content":[],"structured_content":{"ok":true}},"error":null,"status":"completed"}}\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'item_5',
                name: 'mcp__echo__echo_it',
                args: '{}',
                finished: true,
                result: '{"ok":true}',
            },
        ]);
    });

    it('keeps the generic name when the server or tool is missing', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"item.started","item":{"id":"item_6","type":"mcp_tool_call","arguments":"not-an-object","status":"in_progress"}}\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'item_6',
                name: 'mcp_tool_call',
                args: '{"type":"mcp_tool_call"}',
                finished: false,
            },
        ]);
    });
});

describe('QaapCodexStreamAccumulator top-level failures', () => {
    it('shows a top-level error event as an error in the chat', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"error","message":"Something broke"}\n');
        expect(acc.getSegments()).to.deep.equal([{ type: 'text', content: '\n\n**Error:** Something broke' }]);
    });

    it('shows a turn.failed event with its error message', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized"}}\n');
        expect(acc.getSegments()).to.deep.equal([{ type: 'text', content: '\n\n**Error:** unexpected status 401 Unauthorized' }]);
    });

    it('does not show a reconnect notice as an error', () => {
        const acc = new QaapCodexStreamAccumulator();
        acc.push('{"type":"error","message":"Reconnecting... 1/5"}\n');
        expect(acc.getSegments()).to.deep.equal([]);
    });
});
