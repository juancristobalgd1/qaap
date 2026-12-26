// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgUiEvent } from './qaap-ag-ui-transcript-adapter';
import type { QaapAgentContextUsage } from './qaap-agent-context-usage';
import { QaapQaiqStreamAccumulator, type QaapAgentMessageSegment } from './qaap-qaiq-stream';
import { QaapQaiqAgUiStreamEmitter } from './qaap-qaiq-ag-ui-stream';
import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/**
 * Logs of a harness that ran through the Qaap ACP bridge (`qaap-acp-bridge.mjs` in qaap-cloud-workspace) are Claude
 * stream-json whatever the agent id. The same agent id can produce its native format or the bridge's (the bridge is
 * a per-harness flag), so readers decide by content, not by id.
 *
 * The decision cannot rest on the bridge's init line alone: the log readers drop `system/init` lines
 * (`filterQaiqStreamProcessLogLines`) and the task log is read from its tail when it is large. It rests on the first
 * JSON line with a `type`: Claude stream-json uses `stream_event` / `assistant` / `user` / `result` (and `system`),
 * which OpenCode's native `--format json` never does (`text`, `reasoning`, `tool_use`, `step_start`, `step_finish`,
 * `error`). Plain-text lines (Qaap notes, `…(truncated)`) are skipped.
 */
const CLAUDE_STREAM_TYPES = new Set(['stream_event', 'assistant', 'user', 'result']);

/** 'acp' for a line of the bridge's stream, 'native' for any other typed JSON line, undefined when the line says nothing. */
export function classifyQaapAcpBridgeLine(line: string): 'acp' | 'native' | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
        return undefined;
    }
    let parsed: { type?: unknown; qaap_transport?: unknown };
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        return undefined;
    }
    if (CLAUDE_STREAM_TYPES.has(parsed.type) || (parsed.type === 'system' && parsed.qaap_transport === 'acp')) {
        return 'acp';
    }
    return 'native';
}

/** The `…(N chars truncated)` marker that the log readers put in front of a cut log. */
function isTruncationMarker(trimmed: string): boolean {
    return trimmed.startsWith('…(') && trimmed.endsWith('truncated)');
}

/**
 * Decision of ONE complete line: 'acp' for the bridge's stream, 'native' for any other line (plain text or another
 * harness's JSON), undefined for a line that says nothing (blank, a `[qaap]` note, a truncation marker), which is skipped.
 * Decided once and for all by the first line that says something.
 */
export function decideQaapAcpBridgeLine(line: string): 'acp' | 'native' | undefined {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('[qaap]') || isTruncationMarker(trimmed)) {
        return undefined;
    }
    return classifyQaapAcpBridgeLine(trimmed) ?? 'native';
}

/**
 * Decision over a whole text: the first line that says something. A partial last line counts only once the stream
 * ended (`final`). Pure, so readers may call it on the same text again.
 */
function decideBuffer(buffer: string, final: boolean): 'acp' | 'native' | undefined {
    const lines = buffer.split('\n');
    const complete = final ? lines.length : lines.length - 1;
    for (let index = 0; index < complete; index++) {
        const kind = decideQaapAcpBridgeLine(lines[index]);
        if (kind) {
            return kind;
        }
    }
    return undefined;
}

/** True when the first line of a log that says something belongs to the bridge's stream. */
export function isQaapAcpBridgeLog(log: string): boolean {
    return decideBuffer(log, true) === 'acp';
}

/** Minimal shape of a live parser, structurally equal to `QaapAgentStreamAccumulator`. */
interface QaapSniffedStreamAccumulator {
    push(chunk: string): readonly QaapAgentMessageSegment[];
    ingest?(chunk: string): void;
    getSegments(): readonly QaapAgentMessageSegment[];
    getDisplayText(): string;
    getTraceEvents(): readonly QaapTranscriptTraceEventDTO[];
    getTurnUsage?(): QaapAgentContextUsage | undefined;
}

/**
 * Live parser that buffers until the first typed JSON line, then hands the whole stream to the Claude parser (bridge
 * stream) or to the harness's native parser. While undecided, getters answer as the native parser would for what
 * arrived so far.
 */
export class QaapAcpSniffingStreamAccumulator<T extends QaapSniffedStreamAccumulator> implements QaapSniffedStreamAccumulator {

    protected pending = '';
    protected delegate: QaapSniffedStreamAccumulator | undefined;
    /** The reader of the undecided text, reused while the text does not grow (getters are called once per render). */
    protected undecidedReader: QaapSniffedStreamAccumulator | undefined;
    protected undecidedLength = -1;

    constructor(protected readonly createNative: () => T) { }

    /** True once the stream was recognized as the bridge's. */
    get isAcpBridge(): boolean {
        return this.delegate instanceof QaapQaiqStreamAccumulator;
    }

    push(chunk: string): readonly QaapAgentMessageSegment[] {
        if (this.delegate) {
            return this.delegate.push(chunk);
        }
        const buffered = this.decide(chunk);
        return buffered === undefined ? [] : this.delegate!.push(buffered);
    }

    ingest(chunk: string): void {
        const text = this.delegate ? chunk : this.decide(chunk);
        if (text === undefined) {
            return;
        }
        if (this.delegate!.ingest) {
            this.delegate!.ingest(text);
        } else {
            this.delegate!.push(text);
        }
    }

    /** Buffers `chunk`; once it can tell the stream's kind, creates the parser and returns the text it has to read. */
    protected decide(chunk: string): string | undefined {
        this.pending += chunk;
        // Only a newline can complete a line: nothing to decide before one.
        if (!chunk.includes('\n')) {
            return undefined;
        }
        const kind = decideBuffer(this.pending, false);
        if (!kind) {
            return undefined;
        }
        this.delegate = kind === 'acp' ? new QaapQaiqStreamAccumulator() : this.createNative();
        const buffered = this.pending;
        this.pending = '';
        return buffered;
    }

    protected current(): QaapSniffedStreamAccumulator {
        if (this.delegate) {
            return this.delegate;
        }
        if (this.undecidedReader && this.undecidedLength === this.pending.length) {
            return this.undecidedReader;
        }
        // Undecided: the text is append-only, so its length identifies it.
        const kind = decideBuffer(this.pending, true);
        const reader = kind === 'acp' ? new QaapQaiqStreamAccumulator() : this.createNative();
        reader.push(this.pending);
        this.undecidedReader = reader;
        this.undecidedLength = this.pending.length;
        return reader;
    }

    getSegments(): readonly QaapAgentMessageSegment[] {
        return this.current().getSegments();
    }

    getDisplayText(): string {
        return this.current().getDisplayText();
    }

    getTraceEvents(): readonly QaapTranscriptTraceEventDTO[] {
        return this.current().getTraceEvents();
    }

    getTurnUsage(): QaapAgentContextUsage | undefined {
        return this.current().getTurnUsage?.();
    }
}

interface QaapSniffedAgUiEmitter {
    push(chunk: string): QaapAgUiEvent[];
}

/** AG-UI counterpart of {@link QaapAcpSniffingStreamAccumulator}. */
export class QaapAcpSniffingAgUiEmitter implements QaapSniffedAgUiEmitter {

    protected pending = '';
    protected delegate: QaapSniffedAgUiEmitter | undefined;

    constructor(protected readonly createNative: () => QaapSniffedAgUiEmitter) { }

    push(chunk: string): QaapAgUiEvent[] {
        if (this.delegate) {
            return this.delegate.push(chunk);
        }
        this.pending += chunk;
        if (!chunk.includes('\n')) {
            return [];
        }
        const kind = decideBuffer(this.pending, false);
        if (!kind) {
            return [];
        }
        this.delegate = kind === 'acp' ? new QaapQaiqAgUiStreamEmitter() : this.createNative();
        const buffered = this.pending;
        this.pending = '';
        return this.delegate.push(buffered);
    }
}
