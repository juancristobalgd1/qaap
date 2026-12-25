// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMessageSegment } from './qaap-qaiq-stream';
import { segmentsToTraceEvents, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/** The segments and the reply text of a plain-text log. */
export interface QaapPlainTextParse {
    readonly content: string;
    readonly segments: QaapAgentMessageSegment[];
}

/**
 * Live reader of a plain-text harness log (a native CLI that prints its reply, not stream-json). It runs the same parse
 * as the final transcript on the text so far, so the live view and the settled one agree. Structurally a
 * `QaapAgentStreamAccumulator`.
 */
export class QaapPlainTextStreamAccumulator {

    private text = '';
    /** The parse of the text at a given length: the text only grows, so its length identifies it. */
    private parsed: { readonly length: number; readonly result: QaapPlainTextParse } | undefined;

    constructor(private readonly parse: (log: string) => QaapPlainTextParse = log => ({ content: log.trim(), segments: [] })) { }

    push(chunk: string): readonly QaapAgentMessageSegment[] {
        this.text += chunk;
        return this.getSegments();
    }

    getSegments(): readonly QaapAgentMessageSegment[] {
        return this.current().segments;
    }

    getDisplayText(): string {
        return this.current().content;
    }

    getTraceEvents(): readonly QaapTranscriptTraceEventDTO[] {
        const { segments } = this.current();
        return segments.length ? segmentsToTraceEvents(segments) : [];
    }

    protected current(): QaapPlainTextParse {
        if (this.parsed?.length !== this.text.length) {
            this.parsed = { length: this.text.length, result: this.parse(this.text) };
        }
        return this.parsed.result;
    }
}
