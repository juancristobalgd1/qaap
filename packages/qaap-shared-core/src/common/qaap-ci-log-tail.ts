// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The most lines of a CI job log shown to the user. */
export const QAAP_CI_LOG_TAIL_MAX_LINES = 200;

/** The most characters of a CI job log shown to the user (a phone screen, not a terminal). */
export const QAAP_CI_LOG_TAIL_MAX_CHARS = 16_000;

/** A CI job log cut down to the lines a person can read: the last ones, without terminal colour codes. */
export interface QaapCiLogTail {
    readonly text: string;
    readonly lineCount: number;
    /** Lines or characters were dropped before {@link text}. */
    readonly truncated: boolean;
}

/** CSI sequences (colours, cursor moves), OSC sequences (titles, hyperlinks) and two-character escapes. */
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Removes terminal escape sequences; GitHub job logs carry the colours of the job's own output. */
export function stripAnsiEscapes(text: string): string {
    return text.replace(ANSI_ESCAPE_PATTERN, '');
}

/**
 * Keeps the last `maxLines` lines and at most `maxChars` characters of a job log, ANSI-free and with
 * whole lines only. `droppedBefore` says the raw text already lost its beginning (a byte-limited download),
 * so its first line is partial and is dropped.
 */
export function tailCiLog(
    raw: string,
    options: { readonly maxLines?: number; readonly maxChars?: number; readonly droppedBefore?: boolean } = {},
): QaapCiLogTail {
    const maxLines = Math.max(1, options.maxLines ?? QAAP_CI_LOG_TAIL_MAX_LINES);
    const maxChars = Math.max(1, options.maxChars ?? QAAP_CI_LOG_TAIL_MAX_CHARS);
    const lines = stripAnsiEscapes(raw).replace(/\r\n?/g, '\n').split('\n');
    let truncated = options.droppedBefore === true;
    if (truncated && lines.length > 1) {
        lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    let kept = lines;
    if (kept.length > maxLines) {
        kept = kept.slice(kept.length - maxLines);
        truncated = true;
    }
    let text = kept.join('\n');
    if (text.length > maxChars) {
        const cut = text.slice(text.length - maxChars);
        const lineStart = cut.indexOf('\n');
        // Start after the first line break so the kept text never begins with a half line.
        text = lineStart >= 0 ? cut.slice(lineStart + 1) : cut;
        truncated = true;
    }
    return { text, lineCount: text === '' ? 0 : text.split('\n').length, truncated };
}
