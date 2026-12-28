// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { classifyQaapAcpBridgeLine, decideQaapAcpBridgeLine, isQaapAcpBridgeLog, QaapAcpSniffingStreamAccumulator } from './qaap-acp-bridge-stream';
import { filterQaiqStreamProcessLogLines } from './qaap-qaiq-stream';
import { QaapPlainTextStreamAccumulator } from './qaap-plain-text-stream';
import { applyQaapAgUiEventToReducer, createQaapAgUiTraceReducer } from './qaap-ag-ui-transcript-adapter';
import { createAgUiCliStreamEmitter } from './qaap-cli-ag-ui-stream';
import { createAgentStreamAccumulator, parseAgentLogForTranscript } from './qaap-cli-transcript-stream';
import { QaapOpencodeStreamAccumulator } from './qaap-opencode-stream';
import { isQaapTranscriptVisualToolName } from './qaap-agent-visual-protocol';

const BRIDGE_LOG = [
    { type: 'system', subtype: 'init', qaap_transport: 'acp', flavor: 'opencode' },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello from ACP' } } },
    { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Hello from ACP' }] } },
    { type: 'assistant', message: { id: 'acp-tool-c1', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'a.txt', is_error: false }] } },
    { type: 'result', subtype: 'success', is_error: false, result: '', usage: { input_tokens: 10, output_tokens: 2 } },
].map(line => JSON.stringify(line)).join('\n') + '\n';

const NATIVE_OPENCODE_LOG = [
    { type: 'text', part: { type: 'text', text: 'Hello natively', time: { end: 1 } } },
].map(line => JSON.stringify(line)).join('\n') + '\n';

describe('qaap-acp-bridge-stream', () => {

    it('classifies a line by its JSON type, and says nothing about untyped or plain lines', () => {
        expect(classifyQaapAcpBridgeLine(JSON.stringify({ type: 'system', subtype: 'init', qaap_transport: 'acp' }))).to.equal('acp');
        for (const type of ['stream_event', 'assistant', 'user', 'result']) {
            expect(classifyQaapAcpBridgeLine(JSON.stringify({ type })), type).to.equal('acp');
        }
        for (const type of ['text', 'reasoning', 'tool_use', 'step_start', 'step_finish', 'error']) {
            expect(classifyQaapAcpBridgeLine(JSON.stringify({ type })), type).to.equal('native');
        }
        expect(classifyQaapAcpBridgeLine(JSON.stringify({ type: 'system', qaap_transport: 'native' }))).to.equal('native');
        expect(classifyQaapAcpBridgeLine('[qaap] note')).to.equal(undefined);
        expect(classifyQaapAcpBridgeLine('{"type":')).to.equal(undefined);
        expect(classifyQaapAcpBridgeLine('{"no":"type"}')).to.equal(undefined);
        expect(classifyQaapAcpBridgeLine('…(truncated)')).to.equal(undefined);
    });

    it('recognizes a bridge log whose init line was filtered out or whose head was truncated', () => {
        expect(isQaapAcpBridgeLog(`\n\n${BRIDGE_LOG}`)).to.equal(true);
        // The task log readers drop system/init lines.
        const filtered = filterQaiqStreamProcessLogLines(BRIDGE_LOG);
        expect(filtered).to.not.contain('qaap_transport');
        expect(isQaapAcpBridgeLog(filtered)).to.equal(true);
        // A large log is read from its tail.
        expect(isQaapAcpBridgeLog(`…(truncated)\n[qaap] note\n${BRIDGE_LOG.split('\n').slice(3).join('\n')}`)).to.equal(true);
        expect(isQaapAcpBridgeLog(NATIVE_OPENCODE_LOG)).to.equal(false);
        expect(isQaapAcpBridgeLog('plain text only')).to.equal(false);
        // Only the first typed line counts: a bridge-looking line later in a native log is agent content.
        expect(isQaapAcpBridgeLog(NATIVE_OPENCODE_LOG + BRIDGE_LOG)).to.equal(false);
    });

    it('parses a filtered bridge log of an OpenCode turn, live and on replay', () => {
        const filtered = filterQaiqStreamProcessLogLines(BRIDGE_LOG);
        const live = createAgentStreamAccumulator('opencode')!;
        live.push(filtered);
        expect(live.getSegments().map(segment => segment.type)).to.deep.equal(['text', 'tool']);
        expect(parseAgentLogForTranscript('opencode', filtered).content).to.contain('Hello from ACP');
    });

    it('parses a bridge log of an OpenCode turn with the Claude parser, live and on replay', () => {
        const live = createAgentStreamAccumulator('opencode')!;
        // Split in the middle of the first line: nothing is decided before it is complete.
        expect(live.push(BRIDGE_LOG.slice(0, 20))).to.deep.equal([]);
        live.push(BRIDGE_LOG.slice(20));
        const types = live.getSegments().map(segment => segment.type);
        expect(types).to.deep.equal(['text', 'tool']);
        expect(live.getTurnUsage?.()).to.deep.include({ inputTokens: 10, outputTokens: 2 });

        const replayed = parseAgentLogForTranscript('opencode', BRIDGE_LOG);
        expect(replayed.segments.map(segment => segment.type)).to.deep.equal(['text', 'tool']);
        expect(replayed.content).to.contain('Hello from ACP');
    });

    it('keeps the native OpenCode parser for a native log', () => {
        const sniffing = createAgentStreamAccumulator('opencode') as QaapAcpSniffingStreamAccumulator<QaapOpencodeStreamAccumulator>;
        sniffing.push(NATIVE_OPENCODE_LOG);
        expect(sniffing.isAcpBridge).to.equal(false);
        const native = new QaapOpencodeStreamAccumulator();
        native.push(NATIVE_OPENCODE_LOG);
        expect(sniffing.getSegments()).to.deep.equal(native.getSegments());
        expect(sniffing.getDisplayText()).to.equal(native.getDisplayText());
        expect(parseAgentLogForTranscript('opencode', NATIVE_OPENCODE_LOG).content).to.equal(native.getDisplayText());
    });

    it('skips Qaap note lines and truncation markers, then the first line that says something decides', () => {
        const sniffing = createAgentStreamAccumulator('opencode') as QaapAcpSniffingStreamAccumulator<QaapOpencodeStreamAccumulator>;
        expect(sniffing.push('[qaap] a note\n…(12 chars truncated)\n')).to.deep.equal([]);
        expect(sniffing.isAcpBridge).to.equal(false);
        sniffing.push(BRIDGE_LOG);
        expect(sniffing.isAcpBridge).to.equal(true);
        expect(sniffing.getDisplayText()).to.contain('Hello from ACP');
    });

    it('decides native permanently at the first plain-text line, even when a bridge line follows', () => {
        const sniffing = createAgentStreamAccumulator('grok') as QaapAcpSniffingStreamAccumulator<QaapPlainTextStreamAccumulator>;
        sniffing.push('Here is the reply\n');
        expect(sniffing.isAcpBridge).to.equal(false);
        sniffing.push(BRIDGE_LOG);
        expect(sniffing.isAcpBridge).to.equal(false);
        expect(sniffing.getDisplayText()).to.contain('Here is the reply');
        expect(isQaapAcpBridgeLog('Here is the reply\n' + BRIDGE_LOG)).to.equal(false);
    });

    it('decides by the first line with a type: a system init line is the bridge stream, a typed native line is native', () => {
        expect(decideQaapAcpBridgeLine(JSON.stringify({ type: 'system', subtype: 'init', qaap_transport: 'acp' }))).to.equal('acp');
        expect(decideQaapAcpBridgeLine(JSON.stringify({ type: 'text', part: {} }))).to.equal('native');
        expect(decideQaapAcpBridgeLine('plain reply')).to.equal('native');
        expect(decideQaapAcpBridgeLine('   ')).to.equal(undefined);
        expect(decideQaapAcpBridgeLine('[qaap] note')).to.equal(undefined);
        expect(decideQaapAcpBridgeLine('…(3 chars truncated)')).to.equal(undefined);
    });

    it('does not re-parse the same undecided text on every getter, nor the native text on every getter', () => {
        let created = 0;
        let parses = 0;
        const sniffing = new QaapAcpSniffingStreamAccumulator(() => {
            created++;
            return new QaapPlainTextStreamAccumulator(log => {
                parses++;
                return { content: log.trim(), segments: [] };
            });
        });
        sniffing.push('still no newline');
        expect(sniffing.getDisplayText()).to.equal('still no newline');
        expect(sniffing.getDisplayText()).to.equal('still no newline');
        sniffing.getSegments();
        expect(created).to.equal(1);
        expect(parses).to.equal(1);
        // Growing the text makes a new reader, once.
        sniffing.push(' and more');
        sniffing.getDisplayText();
        sniffing.getDisplayText();
        expect(created).to.equal(2);
    });

    it('emits AG-UI events for a bridge log of an OpenCode turn', () => {
        const emitter = createAgUiCliStreamEmitter('opencode')!;
        const events = emitter.push(BRIDGE_LOG);
        expect(events.length).to.be.greaterThan(0);
        expect(JSON.stringify(events)).to.contain('Hello from ACP');
    });

    describe('a turn that says several texts', () => {
        const delta = (type: 'text' | 'thinking', text: string): object => ({
            type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: `${type}_delta`, [type]: text } },
        });
        const message = (...content: object[]): object => ({ type: 'assistant', message: { role: 'assistant', content } });
        const tool = (id: string): object[] => [
            message({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }),
            { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'a.ts' }] } },
        ];
        const trace = (...lines: object[]): string[] => {
            const emitter = createAgUiCliStreamEmitter('opencode')!;
            let state = createQaapAgUiTraceReducer('m');
            for (const line of [{ type: 'system', subtype: 'init', qaap_transport: 'acp' }, ...lines]) {
                for (const event of emitter.push(`${JSON.stringify(line)}\n`)) {
                    state = applyQaapAgUiEventToReducer(state, event);
                }
            }
            return state.traceEvents.map(event => event.type === 'tool_call' ? event.id
                : event.type === 'assistant_text' || event.type === 'thought' ? `${event.type} ${event.status}: ${event.content}` : event.type);
        };

        it('keeps each text once and apart, since the bridge does not mark where a block starts and ends', () => {
            expect(trace(
                delta('thinking', 'Look'), delta('thinking', ' first.'), delta('text', 'I will '), delta('text', 'look.\n'),
                message({ type: 'thinking', thinking: 'Look first.' }, { type: 'text', text: 'I will look.\n' }),
                ...tool('t1'),
                delta('thinking', 'Again.'), delta('text', 'Once more.'),
                message({ type: 'thinking', thinking: 'Again.' }, { type: 'text', text: 'Once more.' }),
                ...tool('t2'),
                delta('text', 'Done: '), delta('text', 'a.ts'),
                message({ type: 'text', text: 'Done: a.ts' }),
                { type: 'result', subtype: 'success', result: 'Done: a.ts' },
            )).to.deep.equal([
                'thought completed: Look first.', 'assistant_text completed: I will look.\n', 't1',
                'thought completed: Again.', 'assistant_text completed: Once more.', 't2',
                'assistant_text completed: Done: a.ts',
            ]);
        });

        it('ends a text at the tool that follows it, also when its whole message comes later or never', () => {
            expect(trace(delta('text', 'Looking.\n'), ...tool('t1'), message({ type: 'text', text: 'Looking.' }), delta('text', 'Looking. Found it.')))
                .to.deep.equal(['assistant_text completed: Looking.\n', 't1', 'assistant_text streaming: Looking. Found it.']);
        });

        it('adds what the stream missed, and nothing else', () => {
            expect(trace(delta('text', 'One, '), message({ type: 'text', text: 'One, two.' }), delta('text', 'Three.'), message({ type: 'text', text: 'Three.' })))
                .to.deep.equal(['assistant_text completed: One, two.', 'assistant_text completed: Three.']);
        });
    });

    describe('Copilot and Grok through the ACP bridge', () => {
        const SERVER = 'qaaq_72401b02c0a3beab';
        const toLog = (lines: unknown[]): string => lines.map(line => JSON.stringify(line)).join('\n') + '\n';
        // The shapes the bridge emits for a Copilot html_render call (title `<server>-html_render`) and a Grok preview call.
        const COPILOT_VISUAL_LOG = toLog([
            { type: 'system', subtype: 'init', qaap_transport: 'acp', flavor: 'copilot' },
            { type: 'assistant', message: { id: 'acp-tool-v1', role: 'assistant', content: [{ type: 'tool_use', id: 'v1', name: `${SERVER}-html_render`, input: { html: '<canvas></canvas>', title: 'Sales by month', height: 360 } }] } },
            { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'v1', content: 'Rendered "Sales by month" in the chat (1 KiB).', is_error: false }] } },
            { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Here is the chart.' }] } },
            { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '' },
        ]);
        const GROK_PREVIEW_LOG = toLog([
            { type: 'system', subtype: 'init', qaap_transport: 'acp', flavor: 'grok' },
            { type: 'assistant', message: { id: 'acp-tool-p1', role: 'assistant', content: [{ type: 'tool_use', id: 'p1', name: `mcp_${SERVER}_preview_status`, input: {} }] } },
            { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p1', content: '{"status":"ready"}', is_error: false }] } },
            { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '' },
        ]);

        it('reads a Copilot bridge log into a visual tool segment with its HTML, live and on replay', () => {
            const replay = parseAgentLogForTranscript('copilot', COPILOT_VISUAL_LOG);
            const tool = replay.segments.find(segment => segment.type === 'tool');
            expect(tool).to.deep.include({ type: 'tool', name: `${SERVER}-html_render`, finished: true });
            expect(isQaapTranscriptVisualToolName(tool?.type === 'tool' ? tool.name : undefined)).to.equal(true);
            expect(JSON.parse(tool?.type === 'tool' ? tool.args : '{}')).to.deep.include({ title: 'Sales by month' });
            expect(replay.content).to.contain('Here is the chart.');
            const live = createAgentStreamAccumulator('copilot')!;
            live.push(COPILOT_VISUAL_LOG);
            expect(live.getSegments().some(segment => segment.type === 'tool' && segment.name === `${SERVER}-html_render`)).to.equal(true);
            expect(live.getDisplayText()).to.equal(replay.content);
        });

        it('reads a Grok bridge log with a preview tool call, and keeps its plain reply', () => {
            const replay = parseAgentLogForTranscript('grok', GROK_PREVIEW_LOG);
            expect(replay.segments.find(segment => segment.type === 'tool')).to.deep.include({ name: `mcp_${SERVER}_preview_status`, finished: true });
            expect(createAgentStreamAccumulator('grok')!.push(GROK_PREVIEW_LOG).some(segment => segment.type === 'tool')).to.equal(true);
        });

        it('keeps a native Copilot transcript in its own formatting, live and on replay', () => {
            const native = '● preview_start (MCP) {"status":"ready"}\nThe app is up.\n';
            const replay = parseAgentLogForTranscript('copilot', native);
            expect(replay.segments.length).to.be.greaterThan(0);
            const live = createAgentStreamAccumulator('copilot')!;
            live.push(native);
            expect(live.getSegments()).to.deep.equal(replay.segments);
            expect(live.getDisplayText()).to.equal(replay.content);
        });

        it('keeps a native Grok reply as plain text', () => {
            const plain = 'Here is a plain Grok reply.';
            expect(parseAgentLogForTranscript('grok', plain)).to.deep.include({ content: plain, segments: [] });
            const live = createAgentStreamAccumulator('grok')!;
            live.push(plain);
            expect(live.getDisplayText()).to.equal(plain);
            expect(live.getSegments()).to.deep.equal([]);
        });
    });
});
