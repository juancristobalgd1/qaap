// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';

/** Chunk size for streaming reads of the legacy aggregate (stays well below V8's string limit). */
export const QAAP_LEGACY_AGGREGATE_CHUNK_CHARS = 64 * 1024 * 1024;

const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const isWhitespace = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

/**
 * Splits one JSON array of objects into raw element strings across arbitrary chunk boundaries.
 * Validates matching `{}`/`[]` nesting and string escapes; rejects malformed input eagerly.
 */
export class QaapJsonArrayElementSplitter {

    protected state: 'before-array' | 'before-element' | 'in-element' | 'after-element' | 'done' = 'before-array';
    protected readonly expectedClose: number[] = [];
    protected inString = false;
    protected escaped = false;
    protected sawElement = false;
    protected parts: string[] = [];

    push(chunk: string): string[] {
        const elements: string[] = [];
        let elementStart = this.state === 'in-element' ? 0 : -1;
        for (let index = 0; index < chunk.length; index++) {
            const code = chunk.charCodeAt(index);
            if (this.state === 'in-element') {
                if (this.inString) {
                    if (this.escaped) {
                        this.escaped = false;
                    } else if (code === BACKSLASH) {
                        this.escaped = true;
                    } else if (code === QUOTE) {
                        this.inString = false;
                    }
                } else if (code === QUOTE) {
                    this.inString = true;
                } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
                    this.expectedClose.push(code === OPEN_BRACE ? CLOSE_BRACE : CLOSE_BRACKET);
                } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
                    if (this.expectedClose.pop() !== code) {
                        throw new Error('Unbalanced JSON array element.');
                    }
                    if (this.expectedClose.length === 0) {
                        this.parts.push(chunk.substring(elementStart, index + 1));
                        elements.push(this.parts.length === 1 ? this.parts[0] : this.parts.join(''));
                        this.parts = [];
                        this.state = 'after-element';
                    }
                }
                continue;
            }
            if (isWhitespace(code)) {
                continue;
            }
            if (this.state === 'before-array') {
                if (code !== OPEN_BRACKET) {
                    throw new Error('Expected a JSON array.');
                }
                this.state = 'before-element';
            } else if (this.state === 'before-element') {
                if (code === CLOSE_BRACKET && !this.sawElement) {
                    this.state = 'done';
                } else if (code === OPEN_BRACE) {
                    this.state = 'in-element';
                    this.sawElement = true;
                    this.expectedClose.push(CLOSE_BRACE);
                    elementStart = index;
                } else {
                    throw new Error('Expected a JSON object as an array element.');
                }
            } else if (this.state === 'after-element') {
                if (code === COMMA) {
                    this.state = 'before-element';
                } else if (code === CLOSE_BRACKET) {
                    this.state = 'done';
                } else {
                    throw new Error('Expected a comma or the end of the JSON array.');
                }
            } else {
                throw new Error('Unexpected text after the JSON array.');
            }
        }
        if (this.state === 'in-element' && chunk.length > 0) {
            this.parts.push(elementStart <= 0 ? chunk : chunk.substring(elementStart));
        }
        return elements;
    }

    end(): void {
        if (this.state !== 'done') {
            throw new Error('The JSON array ended early.');
        }
    }
}

/** Streams a legacy aggregate JSON array element by element without materializing the full string. */
export function forEachLegacyAggregateElement(
    legacy: QaapSqliteStore,
    key: string,
    onElement: (raw: string) => void,
    chunkChars: number = QAAP_LEGACY_AGGREGATE_CHUNK_CHARS,
): number {
    const splitter = new QaapJsonArrayElementSplitter();
    let count = 0;
    for (let start = 0; ; start += chunkChars) {
        const chunk = legacy.readValueChunk(key, start, chunkChars);
        if (chunk === undefined) {
            return 0;
        }
        if (chunk.length === 0) {
            break;
        }
        for (const element of splitter.push(chunk)) {
            count++;
            onElement(element);
        }
        if (chunk.length < chunkChars) {
            break;
        }
    }
    splitter.end();
    return count;
}
