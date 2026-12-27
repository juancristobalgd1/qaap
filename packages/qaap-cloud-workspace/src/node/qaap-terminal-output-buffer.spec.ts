// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { PassThrough } from 'stream';
import { QaapAgentTerminalService, type QaapTrackableTerminalProcess } from './qaap-agent-terminal-service';
import {
    QaapTerminalOutputBuffer,
    QAAP_TERMINAL_MAX_BUFFER_CHARS as MAX_CHARS,
    QAAP_TERMINAL_MAX_STORED_LINES as MAX_LINES,
    QAAP_TERMINAL_SEGMENT_CHARS as SEGMENT_CHARS,
} from './qaap-terminal-output-buffer';

/** The previous implementation, verbatim: it rescanned and rebuilt the whole buffer after every chunk. */
class Oracle {
    text = '';
    offset = 0;
    droppedLines = 0;

    constructor(private readonly maxChars: number, private readonly maxLines: number) { }

    append(chunk: string): void {
        this.text += chunk;
        this.offset += chunk.length;
        if (this.text.length > this.maxChars) {
            const cutIndex = this.text.length - this.maxChars;
            const newline = this.text.indexOf('\n', cutIndex);
            const sliceAt = newline >= 0 ? newline + 1 : cutIndex;
            const dropped = this.text.slice(0, sliceAt);
            this.droppedLines += (dropped.match(/\n/g)?.length ?? 0) || 1;
            this.text = this.text.slice(sliceAt);
        }
        const lineCount = this.text.match(/\n/g)?.length ?? 0;
        if (lineCount > this.maxLines) {
            const lines = this.text.split('\n');
            const excess = lines.length - this.maxLines;
            this.droppedLines += excess;
            this.text = lines.slice(excess).join('\n');
        }
    }
}

function random(seed: number): (bound: number) => number {
    let state = seed;
    return bound => {
        state = (state * 48271) % 2147483647;
        return state % bound;
    };
}

/** A chunk of `length` characters: newline-free, LF, CRLF or blank-line heavy, depending on `lineLength`. */
function chunkOf(next: (bound: number) => number, length: number, lineLength: number): string {
    let chunk = '';
    while (chunk.length < length) {
        const piece = 'é€x'.charAt(next(3)).repeat(1 + next(lineLength || 64));
        chunk += lineLength ? piece + (next(3) ? '\n' : '\r\n') : piece;
    }
    return chunk.slice(next(2) ? chunk.length - length : 0).slice(0, length);
}

describe('QaapTerminalOutputBuffer', () => {
    const compare = (actual: QaapTerminalOutputBuffer, expected: Oracle, readNow: boolean, context: string): void => {
        expect(actual.offset, context).to.equal(expected.offset);
        expect(actual.droppedLines, context).to.equal(expected.droppedLines);
        if (readNow && actual.text !== expected.text) {
            expect.fail(`${context}: ${JSON.stringify(actual.text.slice(0, 200))} != ${JSON.stringify(expected.text.slice(0, 200))}`);
        }
    };

    it('retains exactly what the previous implementation did, for random chunks and read moments (small caps)', () => {
        for (let seed = 1; seed <= 600; seed++) {
            const next = random(seed);
            const maxChars = 1 + next(120);
            const maxLines = 1 + next(12);
            const actual = new QaapTerminalOutputBuffer(maxChars, maxLines, 1 + next(48));
            const expected = new Oracle(maxChars, maxLines);
            const lineLength = [0, 1, 3, 20, 200][next(5)];
            for (let step = 0; step < 40; step++) {
                // Now and then switch the kind of output, so long unterminated lines meet bursts of short ones.
                const chunk = chunkOf(next, 1 + next(next(4) ? 12 : 300), next(6) ? lineLength : [0, 1, 500][next(3)]);
                actual.append(chunk);
                expected.append(chunk);
                compare(actual, expected, next(3) === 0 || step === 39, `seed ${seed} step ${step}`);
                expect(actual.storedChars).to.be.at.most(maxChars + 48 + 300);
            }
        }
    });

    it('matches at the real caps with chunks from 1 byte to 64 KB', () => {
        for (const [seed, lineLength] of [[1, 0], [2, 40], [3, 92], [4, 3], [5, 200_000]]) {
            const next = random(seed);
            const actual = new QaapTerminalOutputBuffer();
            const expected = new Oracle(MAX_CHARS, MAX_LINES);
            for (let step = 0; step < 40; step++) {
                const length = step < 8 ? 64 * 1024 : [1, 2, 100, 4096, 64 * 1024][next(5)];
                const chunk = chunkOf(next, length, lineLength);
                actual.append(chunk);
                expected.append(chunk);
                compare(actual, expected, next(5) === 0 || step === 39, `seed ${seed} step ${step}`);
                expect(actual.storedChars).to.be.at.most(MAX_CHARS + SEGMENT_CHARS + 64 * 1024);
            }
        }
    });

    it('does not rescan or rebuild a full terminal buffer for every chunk', () => {
        const output = new PassThrough();
        const terminal: QaapTrackableTerminalProcess = {
            id: 1,
            write: () => undefined,
            kill: () => undefined,
            createOutputStream: () => output,
            onExit: () => ({ dispose: () => undefined }),
            onError: () => ({ dispose: () => undefined }),
        };
        const service = new QaapAgentTerminalService();
        service.trackProcess(terminal, 'alice');
        output.write(`${'x'.repeat(99)}\n`.repeat(3000));

        const { match, split } = String.prototype;
        const join = Array.prototype.join;
        let charsProcessed = 0;
        /* eslint-disable @typescript-eslint/no-explicit-any */
        String.prototype.match = function (this: string, ...args: any[]): any { charsProcessed += this.length; return match.apply(this, args as any); };
        String.prototype.split = function (this: string, ...args: any[]): any { charsProcessed += this.length; return split.apply(this, args as any); };
        Array.prototype.join = function (this: any[], separator?: string): string {
            const joined = join.call(this, separator);
            charsProcessed += joined.length;
            return joined;
        };
        /* eslint-enable @typescript-eslint/no-explicit-any */
        const chunks = 1000;
        try {
            for (let i = 0; i < chunks; i++) {
                output.write(`${'y'.repeat(99)}\n`);
            }
        } finally {
            String.prototype.match = match;
            String.prototype.split = split;
            Array.prototype.join = join;
        }
        expect(charsProcessed).to.be.at.most(2 * chunks * 100);
        const read = service.read({ ownerLogin: 'alice', cwd: '/', canControl: true }, { terminalId: 1, lines: 1 });
        expect(read.lines).to.deep.equal(['y'.repeat(99)]);
        expect(read.droppedLines).to.equal(4000 - (MAX_LINES - 1));
    });
});
