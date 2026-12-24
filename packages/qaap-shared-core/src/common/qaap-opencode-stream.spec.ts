// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QaapOpencodeStreamAccumulator,
    parseOpencodeFormattedLog,
    parseOpencodeLog,
} from './qaap-opencode-stream';

describe('QaapOpencodeStreamAccumulator', () => {

    it('turns a session error event into an **Error:** notice so a turn that only failed reads as unanswered', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push('{"type":"error","timestamp":1,"sessionID":"ses_1","error":{"name":"UnknownError","data":{"message":"Unexpected server error err_ded1d204"}}}\n');
        expect(acc.getSegments()).to.deep.equal([
            { type: 'text', content: '**Error:** UnknownError: Unexpected server error err_ded1d204' },
        ]);
    });

    it('does not repeat the name when the message carries it, and draws no notice for other errors', () => {
        const named = new QaapOpencodeStreamAccumulator();
        named.push('{"type":"error","error":{"name":"UnknownError","data":{"message":"UnknownError: boom"}}}\n');
        expect(named.getSegments()).to.deep.equal([{ type: 'text', content: '**Error:** UnknownError: boom' }]);
        const other = new QaapOpencodeStreamAccumulator();
        other.push('{"type":"error","error":{"name":"APIError","data":{"message":"Rate limited"}}}\n');
        // Other errors reach the failure card from the raw log, not the reply text.
        expect(other.getSegments()).to.deep.equal([]);
    });

    it('keeps the UnknownError name when the message does not carry it, and ignores an empty error', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push('{"type":"error","error":{"name":"UnknownError","data":{"message":"Provider returned error"}}}\n{"type":"error"}\n');
        expect(acc.getSegments()).to.deep.equal([
            { type: 'text', content: '**Error:** UnknownError: Provider returned error' },
        ]);
    });

    it('keeps an answer given after a recovered session error in its own text segment', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push([
            '{"type":"text","part":{"type":"text","text":"Looking."}}',
            '{"type":"error","error":{"name":"UnknownError","data":{"message":"Unexpected server error"}}}',
            '{"type":"text","part":{"type":"text","text":"Done: fixed the bug."}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            { type: 'text', content: 'Looking.' },
            { type: 'text', content: '**Error:** UnknownError: Unexpected server error' },
            { type: 'text', content: 'Done: fixed the bug.' },
        ]);
    });

    it('keeps two parts of text apart', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push('{"type":"text","part":{"id":"p1","type":"text","text":"I will read it."}}\n{"type":"text","part":{"id":"p2","type":"text","text":"It is fine."}}\n');
        expect(acc.getSegments()).to.deep.equal([{ type: 'text', content: 'I will read it.\n\nIt is fine.' }]);
    });

    it('parses tool_use and text JSON events', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push([
            '{"type":"tool_use","timestamp":1,"sessionID":"s1","part":{"id":"p1","type":"tool","tool":"read","input":{"filePath":"a.ts"},"state":{"status":"completed","output":"ok"}}}',
            '{"type":"text","timestamp":2,"sessionID":"s1","part":{"type":"text","text":"Done."}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'p1',
                name: 'Read',
                args: '{"filePath":"a.ts"}',
                finished: true,
                result: 'ok',
            },
            { type: 'text', content: 'Done.' },
        ]);
    });

    it('keeps reasoning out of the visible answer text segments', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push([
            '{"type":"reasoning","part":{"type":"reasoning","text":"The user only said hi, so no tools."}}',
            '{"type":"text","part":{"type":"text","text":"Hi! How can I help?"}}',
        ].join('\n') + '\n');
        const segments = acc.getSegments();
        expect(segments).to.deep.equal([
            { type: 'thinking', content: 'The user only said hi, so no tools.' },
            { type: 'text', content: 'Hi! How can I help?' },
        ]);
    });

    it('maps reasoning events to thinking segments', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push('{"type":"reasoning","part":{"type":"reasoning","text":"plan step"}}\n');
        expect(acc.getSegments()).to.deep.equal([{ type: 'thinking', content: 'plan step' }]);
    });

    it('captures token metadata from step_finish when OpenCode reports it', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push('{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":900,"output":80,"reasoning":20,"cache":{"read":300,"write":40}}}}\n');
        expect(acc.getTurnUsage()).to.deep.equal({
            inputTokens: 900,
            outputTokens: 80,
            outputTokensTotal: 80,
            reasoningTokens: 20,
            cacheReadInputTokens: 300,
            cacheCreationInputTokens: 40,
        });
    });

    it('sums output across every step_finish of the turn while context follows the latest step', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push([
            '{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":900,"output":80}}}',
            '{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":950,"output":120}}}',
        ].join('\n') + '\n');
        expect(acc.getTurnUsage()).to.deep.equal({ inputTokens: 950, outputTokens: 120, outputTokensTotal: 200 });
    });

    it('maps state.input from newer OpenCode tool_use envelopes', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push('{"type":"tool_use","part":{"id":"p2","type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"pkg.json"},"output":"{}"}}}\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'p2',
                name: 'Read',
                args: '{"filePath":"pkg.json"}',
                finished: true,
                result: '{}',
            },
        ]);
    });

    it('nests child tools under an active task subagent', () => {
        const acc = new QaapOpencodeStreamAccumulator();
        acc.push([
            '{"type":"tool_use","part":{"id":"task-1","type":"tool","tool":"task","input":{"description":"Review auth"},"state":{"status":"completed"}}}',
            '{"type":"tool_use","part":{"id":"read-1","type":"tool","tool":"read","input":{"filePath":"auth.ts"},"parentID":"task-1","state":{"status":"completed","output":"ok"}}}',
        ].join('\n') + '\n');
        expect(acc.getSegments()).to.deep.equal([
            {
                type: 'tool',
                toolUseId: 'task-1',
                name: 'task',
                args: '{"description":"Review auth"}',
                finished: true,
            },
            {
                type: 'tool',
                toolUseId: 'read-1',
                name: 'Read',
                args: '{"filePath":"auth.ts"}',
                finished: true,
                result: 'ok',
                parentToolUseId: 'task-1',
            },
        ]);
    });
});

describe('parseOpencodeFormattedLog', () => {

    it('splits formatted tool lines from the assistant answer', () => {
        const log = [
            '> build · minimax-m3-free',
            '',
            '→ Read artifacts/demo-studio/package.json',
            '→ Read artifacts/demo-studio/src/App.tsx',
            '',
            '$ ls artifacts/demo-studio/src',
            'Canvas.tsx',
            'LeftPanel.tsx',
            '',
            'Está muy sólida. Resumen breve.',
        ].join('\n');
        const { content, segments } = parseOpencodeFormattedLog(log);
        expect(content).to.equal('Está muy sólida. Resumen breve.');
        expect(segments.filter(segment => segment.type === 'tool')).to.have.length(3);
        const bash = segments.find(segment => segment.type === 'tool' && segment.name === 'Bash');
        expect(bash && bash.type === 'tool' && bash.result).to.include('Canvas.tsx');
    });
});

describe('parseOpencodeLog', () => {

    it('prefers JSON when the log contains OpenCode events', () => {
        const log = '{"type":"text","part":{"type":"text","text":"Hola"}}\n';
        const parsed = parseOpencodeLog(log);
        expect(parsed.segments).to.deep.equal([{ type: 'text', content: 'Hola' }]);
    });

    it('falls back to formatted parsing when JSON is absent', () => {
        const log = '→ Read src/index.ts\n\nHello.';
        const parsed = parseOpencodeLog(log);
        expect(parsed.segments.some(segment => segment.type === 'tool')).to.be.true;
        expect(parsed.content).to.equal('Hello.');
    });

    it('does not invent tool segments from plain prose', () => {
        const log = 'Here is a summary:\n\n**Lo bueno**\n- React 19 + Vite 7';
        const parsed = parseOpencodeLog(log);
        expect(parsed.segments.filter(segment => segment.type === 'tool')).to.have.length(0);
        expect(parsed.content).to.include('Here is a summary');
    });

    it('does not show OpenCode log lines as assistant text when no JSON event exists', () => {
        const log = [
            'ERROR 2026-10-24T10:00:00 +5ms service=session.processor level=ERROR run=9e2e9059 message="stream error" providerID=opencode modelID=big-pickle small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached."',
            'INFO 2026-10-24T10:00:01 +1ms service=bus type=session.error',
            '[qaap] OpenCode reported: AI_APICallError: Free usage limit reached.',
            '',
        ].join('\n');
        const parsed = parseOpencodeLog(log);
        expect(parsed.content).to.equal('');
        expect(parsed.segments).to.deep.equal([]);
    });

    it('keeps prose and drops log lines when both are present without JSON', () => {
        const log = 'INFO 2026-10-24T10:00:00 service=llm\nHello from the agent.\n';
        expect(parseOpencodeLog(log).content).to.equal('Hello from the agent.');
    });

    it('ignores log lines next to JSON events', () => {
        const log = [
            'INFO 2026-10-24T10:00:00 service=llm',
            '{"type":"text","part":{"type":"text","text":"Hola"}}',
        ].join('\n');
        expect(parseOpencodeLog(log).segments).to.deep.equal([{ type: 'text', content: 'Hola' }]);
    });
});
