// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { structuredLogResidueText } from './qaap-structured-log-residue';
import type { QaapAgentMessageSegment } from './qaap-qaiq-stream';
import { normalizeQaiqToolName } from './qaap-qaiq-stream';
import type { QaapAgentContextUsage } from './qaap-agent-context-usage';
import { segmentsToTraceEvents, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

interface OpencodeToolPart {
    readonly id?: string;
    readonly type?: string;
    readonly tool?: string;
    readonly input?: Record<string, unknown>;
    readonly text?: string;
    readonly parentID?: string;
    readonly state?: {
        readonly status?: string;
        readonly error?: string;
        readonly output?: string;
        readonly stdout?: string;
        readonly input?: Record<string, unknown>;
    };
    readonly tokens?: {
        readonly input?: number;
        readonly output?: number;
        readonly reasoning?: number;
        readonly cache?: { readonly read?: number; readonly write?: number };
    };
}

interface OpencodeStreamEvent {
    readonly type?: string;
    readonly parentID?: string;
    readonly parent_tool_use_id?: string;
    readonly part?: OpencodeToolPart;
    /** `{ name, data: { message } }` of a session error (`type: "error"`), e.g. `UnknownError`. */
    readonly error?: { readonly name?: string; readonly data?: { readonly message?: string }; readonly message?: string };
}

/**
 * When a session fills up, OpenCode has the model write a summary for itself and prints it like any answer. It has the headings of
 * OpenCode's own template; the user, and the agent that waits for this one, would read it as what was answered.
 */
export function isOpencodeCompactionSummary(text: string): boolean {
    return /^\s*## (?:Objective|Goal)\s*$/m.test(text.split('\n', 3).join('\n'))
        && /^## (?:Work State|Next Move|Next Steps|Accomplished)\s*$/mi.test(text)
        && /^## Relevant Files\b/mi.test(text);
}

/** Matches OpenCode default (non-json) CLI tool lines, e.g. `→ Read path` or `$ npm test`. */
const OPENCODE_FORMATTED_TOOL_LINE = /^(?:→|✱|⎔|⚙|⌁|\$)\s+/u;

const OPENCODE_FORMATTED_HEADER_LINE = /^>\s+/;

/**
 * Incrementally parses OpenCode {@code opencode run --format json} NDJSON into chat segments.
 * Falls back to {@link parseOpencodeFormattedLog} when the log is plain formatted CLI output.
 */
export class QaapOpencodeStreamAccumulator {

    protected buffer = '';
    protected segments: QaapAgentMessageSegment[] = [];
    /** Index of the segment that holds a session error notice; later text never merges into it. */
    protected errorNoticeSegmentIndex = -1;
    protected readonly toolsById = new Map<string, number>();
    protected readonly toolParentById = new Map<string, string>();
    protected activeSubagentToolUseId: string | undefined;
    /** True when at least one line was a valid OpenCode JSON event. */
    protected jsonEvents = 0;
    protected turnUsage: QaapAgentContextUsage | undefined;
    protected lastTextPartId: string | undefined;
    /** Output tokens summed over every `step_finish` of the turn. */
    protected outputTokensTotal = 0;

    getTurnUsage(): QaapAgentContextUsage | undefined {
        return this.turnUsage;
    }

    push(chunk: string): readonly QaapAgentMessageSegment[] {
        if (!chunk) {
            return this.segments;
        }
        this.buffer += chunk;
        if (!chunk.includes('\n')) {
            return this.segments;
        }
        const lines = this.buffer.split('\n');
        this.buffer = lines.pop() ?? '';
        for (const line of lines) {
            this.consumeLine(line.trim());
        }
        return this.segments;
    }

    getSegments(): readonly QaapAgentMessageSegment[] {
        return this.segments;
    }

    consumedJsonEvents(): boolean {
        return this.jsonEvents > 0;
    }

    /** Plain-text fallback for list previews and legacy consumers. */
    getDisplayText(): string {
        const parts: string[] = [];
        for (const segment of this.segments) {
            if (segment.type === 'text' && segment.content.trim()) {
                parts.push(segment.content.trim());
            } else if (segment.type === 'thinking' && segment.content.trim()) {
                parts.push(`[thinking] ${segment.content.trim()}`);
            } else if (segment.type === 'tool') {
                const status = segment.finished ? 'done' : 'running';
                parts.push(`[tool ${status}] ${segment.name}`);
            }
        }
        return parts.join('\n\n');
    }

    getTraceEvents(): readonly QaapTranscriptTraceEventDTO[] {
        return segmentsToTraceEvents(this.segments, { streaming: true });
    }

    protected consumeLine(line: string): void {
        if (!line) {
            return;
        }
        let envelope: OpencodeStreamEvent;
        try {
            envelope = JSON.parse(line) as OpencodeStreamEvent;
        } catch {
            return;
        }
        if (!envelope.type) {
            return;
        }
        this.jsonEvents += 1;
        this.captureUsage(envelope);
        const parentFromEvent = resolveOpencodeParentToolUseId(envelope.parent_tool_use_id ?? envelope.parentID);
        if (parentFromEvent) {
            this.activeSubagentToolUseId = parentFromEvent;
        }
        switch (envelope.type) {
            case 'text':
                if (envelope.part?.text?.trim() && !isOpencodeCompactionSummary(envelope.part.text)) {
                    this.appendText(envelope.part.text, envelope.part.id);
                }
                break;
            case 'reasoning':
                if (envelope.part?.text?.trim()) {
                    this.appendThinking(envelope.part.text);
                }
                break;
            case 'tool_use':
                this.consumeToolPart(envelope.part);
                break;
            case 'error':
                this.appendErrorNotice(envelope.error);
                break;
            default:
                break;
        }
    }

    /**
     * A session error (`{"type":"error","error":{"name":"UnknownError","data":{"message":"Unexpected server error …"}}}`)
     * becomes the same `**Error:**` notice the Codex and QAIQ parsers append, so a turn that only carried the error
     * reads as having no answer and the model-fallback decision can see why it failed (`opencode run` exits 0 after it).
     */
    protected appendErrorNotice(error: OpencodeStreamEvent['error']): void {
        const message = (error?.data?.message ?? error?.message)?.trim();
        const name = error?.name?.trim();
        // Only the server-side UnknownError, the one the model fallback keys on. Other errors (a 403 for model access,
        // credits) already reach the failure card from the raw log; drawing them as reply text would duplicate it.
        if (name !== 'UnknownError') {
            return;
        }
        // The error name is kept even when the message does not say it.
        const text = message?.includes(name) ? message : `${name}: ${message ?? ''}`.trim();
        // Its own segment, closed to later text: an answer OpenCode gives after recovering must stay a separate,
        // usable text segment instead of trailing the notice (the fallback strips a notice to the end of its segment).
        this.segments.push({ type: 'text', content: `**Error:** ${text}` });
        this.errorNoticeSegmentIndex = this.segments.length - 1;
    }

    protected captureUsage(envelope: OpencodeStreamEvent): void {
        if (envelope.type !== 'step_finish' || !envelope.part?.tokens) {
            return;
        }
        const tokens = envelope.part.tokens;
        const inputTokens = Math.max(0, tokens.input ?? 0);
        const outputTokens = Math.max(0, tokens.output ?? 0);
        const reasoningTokens = Math.max(0, tokens.reasoning ?? 0);
        const cacheReadInputTokens = Math.max(0, tokens.cache?.read ?? 0);
        const cacheCreationInputTokens = Math.max(0, tokens.cache?.write ?? 0);
        if (inputTokens + outputTokens + reasoningTokens + cacheReadInputTokens + cacheCreationInputTokens === 0) {
            return;
        }
        this.outputTokensTotal += outputTokens;
        this.turnUsage = {
            inputTokens,
            outputTokens,
            outputTokensTotal: this.outputTokensTotal,
            ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
            ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
            ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
        };
    }

    protected consumeToolPart(part: OpencodeToolPart | undefined): void {
        if (!part || part.type !== 'tool' || !part.tool) {
            return;
        }
        const toolUseId = part.id ?? `opencode-${this.segments.length}`;
        const name = normalizeQaiqToolName(part.tool);
        const input = part.input ?? part.state?.input ?? {};
        const args = JSON.stringify(input);
        const status = part.state?.status;
        const finished = status === 'completed' || status === 'error' || status === undefined;
        const result = extractOpencodeToolResult(part.state);
        const parentFromPart = resolveOpencodeParentToolUseId(part.parentID);
        if (parentFromPart) {
            this.toolParentById.set(toolUseId, parentFromPart);
        }
        if (isOpencodeSubagentSpawnTool(part.tool)) {
            this.upsertTool(toolUseId, name, args, finished, result);
            this.activeSubagentToolUseId = toolUseId;
            return;
        }
        this.upsertTool(toolUseId, name, args, finished, result);
    }

    /** `partId`: OpenCode prints each part once it is complete, so another one is another paragraph. */
    protected appendText(text: string, partId?: string): void {
        if (!text) {
            return;
        }
        const lastIndex = this.segments.length - 1;
        const last = this.segments[lastIndex];
        if (last?.type === 'text' && lastIndex !== this.errorNoticeSegmentIndex) {
            const separate = partId !== undefined && this.lastTextPartId !== undefined && partId !== this.lastTextPartId;
            this.segments[lastIndex] = { type: 'text', content: last.content + (separate ? '\n\n' : '') + text };
            this.lastTextPartId = partId;
            return;
        }
        this.segments.push({ type: 'text', content: text });
        this.lastTextPartId = partId;
    }

    protected appendThinking(text: string): void {
        if (!text) {
            return;
        }
        const last = this.segments[this.segments.length - 1];
        if (last?.type === 'thinking') {
            this.segments[this.segments.length - 1] = { type: 'thinking', content: last.content + text };
            return;
        }
        this.segments.push({ type: 'thinking', content: text });
    }

    protected upsertTool(
        toolUseId: string,
        name: string,
        args: string,
        finished: boolean,
        result?: string,
    ): void {
        let parentToolUseId = this.toolParentById.get(toolUseId);
        if (!parentToolUseId && this.activeSubagentToolUseId && this.activeSubagentToolUseId !== toolUseId) {
            parentToolUseId = this.activeSubagentToolUseId;
            this.toolParentById.set(toolUseId, parentToolUseId);
        }
        const existingIndex = this.toolsById.get(toolUseId);
        const segment: QaapAgentMessageSegment = result !== undefined
            ? {
                type: 'tool',
                toolUseId,
                name,
                args,
                finished,
                result,
                ...(parentToolUseId ? { parentToolUseId } : {}),
            }
            : {
                type: 'tool',
                toolUseId,
                name,
                args,
                finished,
                ...(parentToolUseId ? { parentToolUseId } : {}),
            };
        if (existingIndex !== undefined) {
            this.segments[existingIndex] = segment;
            return;
        }
        this.toolsById.set(toolUseId, this.segments.length);
        this.segments.push(segment);
    }
}

function extractOpencodeToolResult(state: OpencodeToolPart['state']): string | undefined {
    if (!state) {
        return undefined;
    }
    if (typeof state.error === 'string' && state.error.trim()) {
        return `Error: ${state.error.trim()}`;
    }
    if (typeof state.output === 'string' && state.output.trim()) {
        return state.output;
    }
    if (typeof state.stdout === 'string' && state.stdout.trim()) {
        return state.stdout;
    }
    return undefined;
}

/**
 * Parses a full OpenCode log: JSON NDJSON when present, otherwise formatted CLI output.
 */
export function parseOpencodeLog(log: string): { content: string; segments: QaapAgentMessageSegment[] } {
    const jsonAcc = new QaapOpencodeStreamAccumulator();
    // Ensure the final NDJSON line is consumed even when the log has no trailing newline.
    jsonAcc.push(log.endsWith('\n') ? log : `${log}\n`);
    if (jsonAcc.consumedJsonEvents()) {
        const segments = [...jsonAcc.getSegments()];
        return { content: jsonAcc.getDisplayText() || structuredLogResidueText(log), segments };
    }
    const assistantLog = withoutOpencodeLogLines(log);
    if (!assistantLog.trim()) {
        // Only OpenCode/runner log lines (e.g. `--print-logs` errors): not assistant prose.
        return { content: '', segments: [] };
    }
    return parseOpencodeFormattedLog(assistantLog);
}

/** OpenCode `--print-logs` lines and runner `[qaap]` notes: diagnostics, never assistant text. */
const OPENCODE_LOG_LINE = /^(?:DEBUG|INFO|WARN|ERROR)\b|^timestamp=|\blevel=(?:DEBUG|INFO|WARN|ERROR)\b|^\[qaap\]/;

function withoutOpencodeLogLines(log: string): string {
    return log.replace(/\r\n/g, '\n').split('\n')
        .filter(line => !OPENCODE_LOG_LINE.test(line.trim()))
        .join('\n');
}

/**
 * Parses default OpenCode CLI output (`→ Read …`, `$ bash …`, then assistant prose).
 */
export function parseOpencodeFormattedLog(log: string): { content: string; segments: QaapAgentMessageSegment[] } {
    const lines = log.replace(/\r\n/g, '\n').split('\n');
    const segments: QaapAgentMessageSegment[] = [];
    const textLines: string[] = [];
    let toolIndex = 0;

    const flushText = (): void => {
        const content = textLines.join('\n').trim();
        textLines.length = 0;
        if (!content) {
            return;
        }
        const last = segments[segments.length - 1];
        if (last?.type === 'text') {
            segments[segments.length - 1] = { type: 'text', content: `${last.content}\n\n${content}` };
            return;
        }
        segments.push({ type: 'text', content });
    };

    const pushTool = (name: string, args: string, result?: string): void => {
        flushText();
        const toolUseId = `opencode-fmt-${toolIndex++}`;
        segments.push(result !== undefined
            ? { type: 'tool', toolUseId, name, args, finished: true, result }
            : { type: 'tool', toolUseId, name, args, finished: true });
    };

    let index = 0;
    while (index < lines.length) {
        const line = lines[index];
        const trimmed = line.trim();
        if (!trimmed || OPENCODE_FORMATTED_HEADER_LINE.test(trimmed)) {
            index += 1;
            continue;
        }
        if (OPENCODE_FORMATTED_TOOL_LINE.test(trimmed)) {
            if (trimmed.startsWith('$')) {
                const command = trimmed.slice(1).trim();
                index += 1;
                const output: string[] = [];
                while (index < lines.length) {
                    const next = lines[index].trim();
                    if (!next) {
                        const peek = lines[index + 1]?.trim() ?? '';
                        if (peek && !OPENCODE_FORMATTED_TOOL_LINE.test(peek) && !OPENCODE_FORMATTED_HEADER_LINE.test(peek)) {
                            break;
                        }
                        index += 1;
                        continue;
                    }
                    if (OPENCODE_FORMATTED_TOOL_LINE.test(next) || OPENCODE_FORMATTED_HEADER_LINE.test(next)) {
                        break;
                    }
                    output.push(lines[index]);
                    index += 1;
                }
                pushTool('Bash', JSON.stringify({ command }), output.join('\n').trim() || undefined);
                continue;
            }
            const { name, args } = classifyOpencodeFormattedToolLine(trimmed);
            pushTool(name, args);
            index += 1;
            continue;
        }
        textLines.push(line);
        index += 1;
    }
    flushText();

    const display = segments
        .filter((segment): segment is Extract<QaapAgentMessageSegment, { type: 'text' }> => segment.type === 'text')
        .map(segment => segment.content.trim())
        .filter(Boolean)
        .join('\n\n');
    return { content: display || log.trim(), segments };
}

function isOpencodeSubagentSpawnTool(tool: string): boolean {
    const normalized = tool.trim().toLowerCase();
    return normalized === 'task' || normalized === 'agent';
}

function resolveOpencodeParentToolUseId(value: string | undefined): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function classifyOpencodeFormattedToolLine(line: string): { name: string; args: string } {
    const body = line.replace(/^(?:→|✱|⎔|⚙|⌁)\s+/u, '').trim();
    const readMatch = /^Read\s+(.+)$/i.exec(body);
    if (readMatch) {
        return { name: 'Read', args: JSON.stringify({ file_path: readMatch[1] }) };
    }
    const listMatch = /^List(?:\s+(.+))?$/i.exec(body);
    if (listMatch) {
        return { name: 'Glob', args: JSON.stringify({ path: listMatch[1] ?? '.' }) };
    }
    const editMatch = /^Edit\s+(.+)$/i.exec(body);
    if (editMatch) {
        return { name: 'Edit', args: JSON.stringify({ file_path: editMatch[1] }) };
    }
    const writeMatch = /^Write\s+(.+)$/i.exec(body);
    if (writeMatch) {
        return { name: 'Write', args: JSON.stringify({ file_path: writeMatch[1] }) };
    }
    const grepMatch = /^Grep\s+(.+)$/i.exec(body);
    if (grepMatch) {
        return { name: 'Grep', args: JSON.stringify({ pattern: grepMatch[1] }) };
    }
    const globMatch = /^Glob\s+(.+)$/i.exec(body);
    if (globMatch) {
        return { name: 'Glob', args: JSON.stringify({ pattern: globMatch[1] }) };
    }
    const bashMatch = /^Bash\s+(.+)$/i.exec(body);
    if (bashMatch) {
        return { name: 'Bash', args: JSON.stringify({ command: bashMatch[1] }) };
    }
    return { name: 'Tool', args: JSON.stringify({ title: body }) };
}
