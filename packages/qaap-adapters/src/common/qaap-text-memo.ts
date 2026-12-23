// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Texts kept at once, and their length together: a long task has hundreds of steps, each asked about on every update. */
const QAAP_TEXT_MEMO_MAX_ENTRIES = 2_000;
const QAAP_TEXT_MEMO_MAX_CHARS = 4_000_000;

/**
 * Remembers the result of a pure function of one text. The transcript asks the same questions about every step of a task
 * each time one of them changes; the unchanged ones are answered from here. Forgets everything when it is full.
 */
export class QaapTextMemo<T> {
    protected readonly results = new Map<string, T>();
    protected chars = 0;

    constructor(protected readonly compute: (text: string) => T) { }

    get(text: string): T {
        const known = this.results.get(text);
        if (known !== undefined || this.results.has(text)) {
            return known as T;
        }
        const result = this.compute(text);
        if (this.results.size >= QAAP_TEXT_MEMO_MAX_ENTRIES || this.chars + text.length > QAAP_TEXT_MEMO_MAX_CHARS) {
            this.results.clear();
            this.chars = 0;
        }
        if (text.length <= QAAP_TEXT_MEMO_MAX_CHARS) {
            this.results.set(text, result);
            this.chars += text.length;
        }
        return result;
    }
}
