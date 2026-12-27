// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const QAAP_TERMINAL_MAX_BUFFER_CHARS = 256 * 1024;
export const QAAP_TERMINAL_MAX_STORED_LINES = 2000;
/** Small chunks are joined into segments of at least this size; a segment is released once it is wholly trimmed away. */
export const QAAP_TERMINAL_SEGMENT_CHARS = 16 * 1024;

/**
 * The retained tail of one terminal's output, capped in characters and lines.
 *
 * The caps are applied after every chunk, so what is retained depends on where chunks start and end. That decision is
 * made from the positions of the newlines alone, in time proportional to the chunk; the retained string is only built
 * when something reads {@link text}. Rebuilding it per chunk blocked the backend for seconds on a chatty terminal.
 *
 * Memory: at most `maxChars + segmentChars + largest chunk` characters and, between chunks, `2 * maxLines` newline
 * positions.
 */
export class QaapTerminalOutputBuffer {

    /** Characters appended since the terminal was tracked. */
    offset = 0;
    /** Lines trimmed from the front so far. */
    droppedLines = 0;

    /** Absolute offset of the first retained character. */
    protected start = 0;
    /** Joined older output; `segmentsBase` is the absolute offset of the first segment. */
    protected readonly segments: string[] = [];
    protected segmentsBase = 0;
    protected pending: string[] = [];
    protected pendingChars = 0;
    /** Absolute offsets of the retained newlines, from index `newlineHead` on. */
    protected readonly newlines: number[] = [];
    protected newlineHead = 0;

    constructor(
        protected readonly maxChars = QAAP_TERMINAL_MAX_BUFFER_CHARS,
        protected readonly maxLines = QAAP_TERMINAL_MAX_STORED_LINES,
        protected readonly segmentChars = QAAP_TERMINAL_SEGMENT_CHARS,
    ) { }

    /** Characters currently held in memory for the retained text, including not yet released trimmed ones. */
    get storedChars(): number {
        return this.offset - this.segmentsBase;
    }

    /** The retained output, built on every call: read it once per operation. */
    get text(): string {
        return this.segments.concat(this.pending).join('').slice(this.start - this.segmentsBase);
    }

    append(chunk: string): void {
        for (let index = chunk.indexOf('\n'); index >= 0; index = chunk.indexOf('\n', index + 1)) {
            this.newlines.push(this.offset + index);
        }
        this.offset += chunk.length;
        this.pending.push(chunk);
        this.pendingChars += chunk.length;
        if (this.pendingChars >= this.segmentChars) {
            this.segments.push(this.pending.join(''));
            this.pending = [];
            this.pendingChars = 0;
        }
        this.trim();
    }

    protected trim(): void {
        if (this.offset - this.start > this.maxChars) {
            // Cut after the first newline that leaves at most `maxChars`, or mid-line when there is none.
            const cut = this.offset - this.maxChars;
            const before = this.newlineHead;
            while (this.newlineHead < this.newlines.length && this.newlines[this.newlineHead] < cut) {
                this.newlineHead++;
            }
            this.start = this.newlineHead < this.newlines.length ? this.newlines[this.newlineHead++] + 1 : cut;
            this.droppedLines += (this.newlineHead - before) || 1;
        }
        const lineCount = this.newlines.length - this.newlineHead;
        if (lineCount > this.maxLines) {
            // The partial last line counts as one of the `maxLines`.
            const excess = lineCount + 1 - this.maxLines;
            this.newlineHead += excess;
            this.start = this.newlines[this.newlineHead - 1] + 1;
            this.droppedLines += excess;
        }
        while (this.segments.length > 0 && this.segmentsBase + this.segments[0].length <= this.start) {
            this.segmentsBase += this.segments.shift()!.length;
        }
        if (this.newlineHead > this.maxLines) {
            this.newlines.splice(0, this.newlineHead);
            this.newlineHead = 0;
        }
    }
}
