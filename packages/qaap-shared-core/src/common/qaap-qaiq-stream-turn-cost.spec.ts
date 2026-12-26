// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapAcpSniffingStreamAccumulator } from './qaap-acp-bridge-stream';
import { QaapPlainTextStreamAccumulator } from './qaap-plain-text-stream';
import {
    collapseConsecutiveDuplicateParagraphs,
    collapseExactRepeatedText,
    dedupeAgentMessageTextSegments,
    dropRepeatedFailureParagraphs,
    joinDistinctTextSegments,
    QaapQaiqStreamAccumulator,
    stripLeadingParagraphsInPriorText,
    type QaapAgentMessageSegment,
} from './qaap-qaiq-stream';

/** The quadratic dedupe this one replaced, as the oracle. */
function referenceDedupe(segments: readonly QaapAgentMessageSegment[]): QaapAgentMessageSegment[] {
    const result: QaapAgentMessageSegment[] = [];
    let priorText = '';
    const collect = (): string => result.flatMap(entry => entry.type === 'text' && entry.content.trim() ? [entry.content.trim()] : []).join('\n\n');
    for (const segment of segments) {
        if (segment.type !== 'text') {
            result.push(segment);
            continue;
        }
        let chunk = collapseExactRepeatedText(collapseConsecutiveDuplicateParagraphs(segment.content.trim()));
        if (!chunk) {
            continue;
        }
        chunk = stripLeadingParagraphsInPriorText(chunk, priorText) ?? '';
        chunk = dropRepeatedFailureParagraphs(chunk, priorText);
        if (!chunk) {
            continue;
        }
        const last = result[result.length - 1];
        if (last?.type === 'text') {
            const joined = joinDistinctTextSegments(last.content, chunk);
            if (joined !== last.content) {
                result[result.length - 1] = { type: 'text', content: joined };
            }
            priorText = collect();
            continue;
        }
        if (result.some(entry => entry.type === 'text' && entry.content.trim() === chunk)) {
            continue;
        }
        result.push({ type: 'text', content: chunk });
        priorText = priorText ? `${priorText}\n\n${chunk}` : chunk;
    }
    return result;
}

/** Seeded, so a failure is reproducible. */
function randomizer(seed: number): (bound: number) => number {
    let state = seed;
    return bound => {
        state = (state * 48271) % 2147483647;
        return state % bound;
    };
}

const PIECES = [
    'Reading the file.', 'the file.', 'Done', 'asked.', 'I will read it now and report back to you shortly.',
    'report back to you shortly.', 'Stopped: repeated tool failures.', 'Bash failed 3 times with exit 1.', ' ', '\n', '\n\n', '\n\n\n', 'a', 'ab', '',
];

function randomText(next: (bound: number) => number): string {
    let text = '';
    for (let count = 1 + next(6); count > 0; count--) {
        text += PIECES[next(PIECES.length)];
    }
    return text;
}

function randomLine(next: (bound: number) => number, tools: string[]): string {
    const se = (event: object): object => ({ type: 'stream_event', event });
    const assistant = (block: object): object => ({ type: 'assistant', message: { content: [block] } });
    const tool = (): string => tools[next(tools.length)] ?? 'missing';
    switch (next(9)) {
        case 0: return JSON.stringify(se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: randomText(next) } }));
        case 1: return JSON.stringify(se({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: randomText(next) } }));
        case 2: return JSON.stringify(assistant({ type: 'text', text: randomText(next) }));
        case 3: return JSON.stringify(assistant({ type: 'thinking', thinking: randomText(next) }));
        case 4: {
            const id = `t${tools.length}`;
            tools.push(id);
            return JSON.stringify(se({ type: 'content_block_start', index: 1 + next(2), content_block: { type: 'tool_use', id, name: 'read', input: {} } }));
        }
        case 5: return JSON.stringify(se({ type: 'content_block_delta', index: 1 + next(2), delta: { type: 'input_json_delta', partial_json: next(2) ? '{"file_path":"a' : '"}' } }));
        case 6: return JSON.stringify(assistant({ type: 'tool_use', id: tool(), name: 'read', input: next(2) ? {} : { file_path: `f${next(3)}` } }));
        case 7: return JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tool(), content: randomText(next), is_error: !next(4) }] } });
        default: return JSON.stringify(se({ type: 'content_block_stop', index: next(3) }));
    }
}

class CountingAccumulator extends QaapQaiqStreamAccumulator {
    rebuilds = 0;
    protected override rebuildSegments(): void {
        this.rebuilds++;
        super.rebuildSegments();
    }
}

describe('qaap-qaiq-stream turn cost', () => {

    it('dedupes text segments exactly like the previous implementation', () => {
        const next = randomizer(7);
        for (let round = 0; round < 3000; round++) {
            const segments: QaapAgentMessageSegment[] = [];
            for (let count = next(12); count > 0; count--) {
                segments.push(next(4) === 0
                    ? { type: 'thinking', content: 'hm' }
                    : { type: 'text', content: randomText(next) });
            }
            expect(dedupeAgentMessageTextSegments(segments), JSON.stringify(segments)).to.deep.equal(referenceDedupe(segments));
        }
    });

    it('reads the text of each segment a bounded number of times, however long the turn', () => {
        const segments: QaapAgentMessageSegment[] = Array.from({ length: 400 }, (_, i) => i % 2 === 0
            ? { type: 'text', content: `Step ${i}: checking the next module.` }
            : { type: 'tool', toolUseId: `t${i}`, name: 'Read', args: '{}', finished: true });
        const length = segments.reduce((sum, segment) => sum + (segment.type === 'text' ? segment.content.length : 0), 0);
        const { split, trim } = String.prototype;
        let read = 0;
        String.prototype.split = function (this: string, ...args: unknown[]): string[] {
            read += this.length;
            return Reflect.apply(split, this, args);
        } as typeof String.prototype.split;
        String.prototype.trim = function (this: string): string {
            read += this.length;
            return Reflect.apply(trim, this, []);
        };
        try {
            expect(dedupeAgentMessageTextSegments(segments)).to.have.length(400);
        } finally {
            String.prototype.split = split;
            String.prototype.trim = trim;
        }
        // A fixed number of passes over each segment; reading the earlier ones again would be hundreds.
        expect(read).to.be.at.most(length * 15);
    });

    it('does not rebuild the segments while ingesting, only when they are read', () => {
        const stream = new CountingAccumulator();
        const next = randomizer(3);
        const tools: string[] = [];
        for (let i = 0; i < 500; i++) {
            stream.ingest(`${randomLine(next, tools)}\n`);
        }
        expect(stream.rebuilds).to.equal(0);
        stream.getSegments();
        stream.getDisplayText();
        stream.getTraceEvents();
        expect(stream.rebuilds).to.equal(1);
    });

    it('reads the same however many lines were ingested between two reads', () => {
        for (let seed = 1; seed <= 200; seed++) {
            const next = randomizer(seed);
            const eager = new QaapQaiqStreamAccumulator();
            const lazy = new QaapQaiqStreamAccumulator();
            const tools: string[] = [];
            for (let i = 0; i < 80; i++) {
                const line = `${randomLine(next, tools)}\n`;
                eager.push(line);
                lazy.ingest(line);
                if (next(10) === 0) {
                    expect(lazy.getSegments(), `seed ${seed} line ${i}`).to.deep.equal(eager.getSegments());
                }
            }
            expect(lazy.getSegments(), `seed ${seed}`).to.deep.equal(eager.getSegments());
            expect(lazy.getDisplayText()).to.equal(eager.getDisplayText());
        }
    });
});

describe('qaap-acp-bridge-stream turn cost', () => {

    const lines = [
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' there' } } },
    ].map(line => `${JSON.stringify(line)}\n`);

    it('defers the rebuild of a bridged stream too, and reads the same as when pushed', () => {
        const eager = new QaapAcpSniffingStreamAccumulator(() => new QaapPlainTextStreamAccumulator());
        const lazy = new QaapAcpSniffingStreamAccumulator(() => new QaapPlainTextStreamAccumulator());
        let rebuilds = 0;
        const rebuild = (QaapQaiqStreamAccumulator.prototype as unknown as { rebuildSegments(): void }).rebuildSegments;
        const prototype = QaapQaiqStreamAccumulator.prototype as unknown as { rebuildSegments(): void };
        lines.forEach(line => eager.push(line));
        prototype.rebuildSegments = function (this: unknown): void {
            rebuilds++;
            rebuild.call(this);
        };
        try {
            lines.forEach(line => lazy.ingest(line));
            expect(rebuilds).to.equal(0);
            expect(lazy.getSegments()).to.deep.equal(eager.getSegments()).and.to.have.length(1);
            expect(rebuilds).to.equal(1);
        } finally {
            prototype.rebuildSegments = rebuild;
        }
    });

    it('feeds a native stream through ingest', () => {
        const eager = new QaapAcpSniffingStreamAccumulator(() => new QaapPlainTextStreamAccumulator());
        const lazy = new QaapAcpSniffingStreamAccumulator(() => new QaapPlainTextStreamAccumulator());
        for (const chunk of ['plain ', 'reply\n', 'and more\n']) {
            eager.push(chunk);
            lazy.ingest(chunk);
        }
        expect(lazy.getDisplayText()).to.equal(eager.getDisplayText()).and.to.contain('and more');
    });
});
