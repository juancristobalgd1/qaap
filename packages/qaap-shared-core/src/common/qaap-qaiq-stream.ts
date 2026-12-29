// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { type ClaudeStreamUsageLike, type QaapAgentContextUsage, usageFromClaudeStream } from './qaap-agent-context-usage';
import { segmentsToTraceEvents, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/** One renderable block in a QAIQ / Claude Code stream-json transcript. */
export type QaapAgentMessageSegment =
    | { readonly type: 'text'; readonly content: string }
    | { readonly type: 'thinking'; readonly content: string }
    | {
        readonly type: 'tool';
        readonly toolUseId: string;
        readonly name: string;
        readonly args: string;
        readonly finished: boolean;
        readonly result?: string;
        /** True when the tool call finished with an error; `result` then carries the error text. */
        readonly error?: boolean;
        readonly parentToolUseId?: string;
    };

interface ContentBlock {
    readonly type?: string;
    readonly text?: string;
    readonly thinking?: string;
    readonly data?: string;
    readonly id?: string;
    readonly name?: string;
    readonly input?: Record<string, unknown>;
    readonly tool_use_id?: string;
    readonly content?: unknown;
    readonly is_error?: boolean;
}

interface StreamMessageEnvelope {
    readonly type?: string;
    readonly timestamp_ms?: number;
    readonly parent_tool_use_id?: string | null;
    readonly message?: {
        readonly id?: string;
        readonly content?: ContentBlock[] | string;
        readonly usage?: ClaudeStreamUsageLike;
    };
    readonly usage?: ClaudeStreamUsageLike;
    readonly event?: {
        readonly type?: string;
        readonly index?: number;
        readonly content_block?: ContentBlock;
        readonly delta?: {
            readonly type?: string;
            readonly text?: string;
            readonly thinking?: string;
            readonly partial_json?: string;
        };
    };
    readonly result?: string;
    readonly is_error?: boolean;
}

interface ToolResultState {
    readonly result: string;
    readonly isError: boolean;
}

/**
 * Incrementally parses QAIQ / Claude Code {@code --output-format stream-json} NDJSON.
 *
 * Canonical model: assistant snapshots append to an ordered block list; segments are always
 * rebuilt from that list (plus optional live stream_event overlay). That avoids replay
 * duplicates from mixing incremental stdout chunks with snapshot re-emits.
 */
export class QaapQaiqStreamAccumulator {

    protected buffer = '';
    /**
     * Built from the sources below, lazily. Never read it directly: it may be out of date. Read {@link currentSegments},
     * and call {@link invalidateSegments} after changing any source.
     */
    protected builtSegments: QaapAgentMessageSegment[] = [];
    protected segmentsStale = false;
    /** Ordered assistant content blocks accumulated from timestamped snapshots. */
    protected transcriptBlocks: ContentBlock[] = [];
    protected readonly toolResults = new Map<string, ToolResultState>();
    protected liveText = '';
    protected liveThinking = '';
    /** When true, ignore assistant snapshots without {@code timestamp_ms} (buffered flushes). */
    protected sawTimestampedAssistant = false;
    protected readonly toolsById = new Map<string, number>();
    /** Parent Agent/Task toolUseId keyed by child tool id (stream-json parent_tool_use_id). */
    protected readonly toolParentById = new Map<string, string>();
    protected activeEnvelopeParentToolUseId: string | undefined;
    /** In-flight tool_use blocks keyed by stream index — args grow via input_json_delta. */
    protected readonly liveToolsByIndex = new Map<number, { readonly id: string; readonly name: string; args: string }>();
    /**
     * Fallback args for tool ids when an assistant snapshot upserts a tool_use with empty
     * `input` after live `input_json_delta` already accumulated a richer payload.
     */
    protected readonly preservedToolArgsById = new Map<string, string>();
    /**
     * Usage of the latest API call of the in-flight turn (assistant snapshot); the aggregate
     * `result` usage is only a fallback when no per-call usage was reported.
     */
    protected turnUsage: QaapAgentContextUsage | undefined;
    /**
     * Largest output count seen per API message id. The same message is re-emitted as it grows, so
     * taking the max per id and summing across ids gives the turn's output without double counting.
     */
    protected readonly outputByMessageId = new Map<string, number>();
    /** Output from usage snapshots that carried no message id; these cannot be deduplicated. */
    protected unkeyedOutputTokens = 0;

    getTurnUsage(): QaapAgentContextUsage | undefined {
        return this.turnUsage;
    }

    push(chunk: string): readonly QaapAgentMessageSegment[] {
        this.ingest(chunk);
        return this.currentSegments();
    }

    /** {@link push} without rebuilding the segments, for callers that read them later or not at all. */
    ingest(chunk: string): void {
        if (!chunk) {
            return;
        }
        this.buffer += chunk;
        if (!chunk.includes('\n')) {
            return;
        }
        const lines = this.buffer.split('\n');
        this.buffer = lines.pop() ?? '';
        for (const line of lines) {
            this.consumeLine(line.trim());
        }
    }

    getSegments(): readonly QaapAgentMessageSegment[] {
        return this.currentSegments();
    }

    protected currentSegments(): readonly QaapAgentMessageSegment[] {
        if (this.segmentsStale) {
            this.rebuildSegments();
        }
        return this.builtSegments;
    }

    protected invalidateSegments(): void {
        this.segmentsStale = true;
    }

    /** Plain-text fallback for list previews and legacy consumers. */
    getDisplayText(): string {
        const parts: string[] = [];
        for (const segment of this.currentSegments()) {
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
        return segmentsToTraceEvents(this.currentSegments(), { streaming: true });
    }

    protected consumeLine(line: string): void {
        if (!line) {
            return;
        }
        let envelope: StreamMessageEnvelope;
        try {
            envelope = JSON.parse(line) as StreamMessageEnvelope;
        } catch {
            return;
        }
        const type = envelope.type;
        if (typeof envelope.parent_tool_use_id === 'string' && envelope.parent_tool_use_id.trim()) {
            this.activeEnvelopeParentToolUseId = envelope.parent_tool_use_id.trim();
        }
        if (type === 'system') {
            return;
        }
        if (type === 'stream_event') {
            this.handleStreamEvent(envelope);
            return;
        }
        if (type === 'assistant' || type === 'user') {
            this.captureUsage(envelope.message?.usage, envelope.message?.id);
            this.handleTranscriptMessage(envelope);
            return;
        }
        if (type === 'result') {
            // The `result` usage is summed across every API call of the turn, so it overstates
            // the context window. Prefer the latest per-call snapshot (assistant message: its
            // input + cache is the live context); fall back to the aggregate only when the
            // stream reported no per-call usage at all.
            if (!this.turnUsage) {
                this.captureUsage(envelope.usage);
            }
            this.preferResultOutputTotal(envelope.usage);
            if (typeof envelope.result === 'string' && envelope.result.trim()) {
                const resultText = envelope.result.trim();
                if (envelope.is_error) {
                    this.liveText = mergeIncrementalStreamText(this.liveText, `\n\n**Error:** ${resultText}`);
                } else {
                    this.liveText = mergeIncrementalStreamText(this.liveText, resultText);
                }
                this.invalidateSegments();
            }
        }
    }

    /**
     * Keeps the latest snapshot's input/context numbers and records its output in the turn total.
     * A snapshot with a message id replaces that id's earlier output only when larger.
     */
    protected captureUsage(usage: ClaudeStreamUsageLike | undefined, messageId?: string): void {
        const parsed = usageFromClaudeStream(usage);
        if (!parsed) {
            return;
        }
        const key = messageId?.trim();
        if (key) {
            this.outputByMessageId.set(key, Math.max(this.outputByMessageId.get(key) ?? 0, parsed.outputTokens));
        } else {
            this.unkeyedOutputTokens += parsed.outputTokens;
        }
        this.turnUsage = { ...parsed, outputTokensTotal: this.cumulativeOutputTokens() };
    }

    /** The `result` event's output count is the turn total; it wins when it exceeds the per-message sum. */
    protected preferResultOutputTotal(usage: ClaudeStreamUsageLike | undefined): void {
        const reported = usage?.output_tokens;
        if (!this.turnUsage || typeof reported !== 'number' || reported <= this.cumulativeOutputTokens()) {
            return;
        }
        this.turnUsage = { ...this.turnUsage, outputTokensTotal: reported };
    }

    protected cumulativeOutputTokens(): number {
        let total = this.unkeyedOutputTokens;
        for (const output of this.outputByMessageId.values()) {
            total += output;
        }
        return total;
    }

    protected handleStreamEvent(envelope: StreamMessageEnvelope): void {
        const event = envelope.event;
        if (!event?.type) {
            return;
        }
        if (event.type === 'content_block_start') {
            const block = event.content_block;
            if (
                block?.type === 'tool_use'
                && block.id
                && block.name
                && event.index !== undefined
            ) {
                this.liveToolsByIndex.set(event.index, {
                    id: block.id,
                    name: block.name,
                    args: block.input && Object.keys(block.input).length > 0
                        ? JSON.stringify(block.input)
                        : '',
                });
                if (this.activeEnvelopeParentToolUseId) {
                    this.toolParentById.set(block.id, this.activeEnvelopeParentToolUseId);
                }
                this.invalidateSegments();
            }
            return;
        }
        if (event.type === 'content_block_delta') {
            const delta = event.delta;
            if (!delta?.type) {
                return;
            }
            if (delta.type === 'text_delta' && delta.text) {
                this.liveText = mergeIncrementalStreamText(this.liveText, delta.text);
                this.invalidateSegments();
            } else if (delta.type === 'thinking_delta' && delta.thinking) {
                this.liveThinking = mergeIncrementalStreamText(this.liveThinking, delta.thinking);
                this.invalidateSegments();
            } else if (
                delta.type === 'input_json_delta'
                && delta.partial_json
                && event.index !== undefined
            ) {
                const live = this.liveToolsByIndex.get(event.index);
                if (live) {
                    this.liveToolsByIndex.set(event.index, {
                        ...live,
                        args: live.args + delta.partial_json,
                    });
                    this.invalidateSegments();
                }
            }
            return;
        }
        if (event.type === 'content_block_stop' && event.index !== undefined) {
            this.invalidateSegments();
        }
    }

    protected handleTranscriptMessage(envelope: StreamMessageEnvelope): void {
        if (envelope.type === 'assistant') {
            if (envelope.timestamp_ms !== undefined) {
                this.sawTimestampedAssistant = true;
            } else if (this.sawTimestampedAssistant) {
                return;
            }
            const raw = envelope.message?.content;
            if (!raw) {
                return;
            }
            const blocks = typeof raw === 'string' ? [{ type: 'text', text: raw }] : raw;
            if (!Array.isArray(blocks)) {
                return;
            }
            this.ingestAssistantSnapshot(blocks, this.resolveEnvelopeParentToolUseId(envelope));
            this.forgetSupersededToolArgs();
            this.liveText = '';
            this.liveThinking = '';
            this.invalidateSegments();
            return;
        }
        const raw = envelope.message?.content;
        if (!raw) {
            return;
        }
        const blocks = typeof raw === 'string' ? [{ type: 'text', text: raw }] : raw;
        if (!Array.isArray(blocks)) {
            return;
        }
        let changed = false;
        for (const block of blocks) {
            if (block.type === 'tool_result' && block.tool_use_id) {
                const result = typeof block.content === 'string'
                    ? block.content
                    : JSON.stringify(block.content ?? '');
                this.toolResults.set(block.tool_use_id, { result, isError: !!block.is_error });
                changed = true;
            }
        }
        if (changed) {
            this.invalidateSegments();
        }
    }

    protected resolveEnvelopeParentToolUseId(envelope: StreamMessageEnvelope): string | undefined {
        if (typeof envelope.parent_tool_use_id === 'string' && envelope.parent_tool_use_id.trim()) {
            return envelope.parent_tool_use_id.trim();
        }
        return this.activeEnvelopeParentToolUseId;
    }

    /**
     * Drop preserved args of tools whose block now carries its input. Done per snapshot, not at rebuild time:
     * rebuilds are lazy, so a later empty-input snapshot must not find what an earlier one superseded.
     */
    protected forgetSupersededToolArgs(): void {
        if (this.preservedToolArgsById.size === 0) {
            return;
        }
        for (const block of this.transcriptBlocks) {
            if (block.id && block.input && Object.keys(block.input).length > 0) {
                this.preservedToolArgsById.delete(block.id);
            }
        }
    }

    /** Merge one assistant snapshot into the canonical block list (source of truth). */
    protected ingestAssistantSnapshot(
        blocks: readonly ContentBlock[],
        parentToolUseId?: string,
    ): void {
        for (const block of blocks) {
            switch (block.type) {
                case 'text':
                    if (block.text) {
                        this.ingestAssistantTextBlock(block.text);
                    }
                    break;
                case 'thinking':
                    if (block.thinking) {
                        this.ingestAssistantThinkingBlock(block.thinking);
                    }
                    break;
                case 'redacted_thinking':
                    if (block.data) {
                        this.ingestAssistantThinkingBlock(block.data);
                    }
                    break;
                case 'tool_use':
                case 'server_tool_use':
                    if (block.id && block.name) {
                        if (parentToolUseId) {
                            this.toolParentById.set(block.id, parentToolUseId);
                        }
                        this.upsertTranscriptToolBlock(block);
                    }
                    break;
                default:
                    break;
            }
        }
    }

    protected ingestAssistantTextBlock(text: string): void {
        const priorText = collectTextFromTranscriptBlocks(this.transcriptBlocks);
        const trimmed = collapseExactRepeatedText(text.trim());
        if (!trimmed) {
            return;
        }
        if (priorText && (trimmed === priorText || trimmed === priorText + priorText)) {
            return;
        }
        if (!priorText) {
            this.transcriptBlocks.push({ type: 'text', text: trimmed });
            return;
        }
        if (trimmed.startsWith(priorText) && trimmed.length > priorText.length) {
            const suffix = trimmed.slice(priorText.length);
            if (/^\s*\n/.test(suffix)) {
                const remainder = stripLeadingParagraphsInPriorText(trimmed, priorText);
                if (remainder) {
                    this.transcriptBlocks.push({ type: 'text', text: remainder });
                }
                return;
            }
            this.consolidateTranscriptText(trimmed);
            return;
        }
        const stripped = stripLeadingParagraphsInPriorText(trimmed, priorText);
        if (!stripped) {
            return;
        }
        const last = this.transcriptBlocks[this.transcriptBlocks.length - 1];
        if (last?.type === 'text' && last.text && this.isInlineTextContinuation(last.text, text)) {
            this.transcriptBlocks[this.transcriptBlocks.length - 1] = {
                type: 'text',
                text: last.text + text,
            };
            return;
        }
        this.transcriptBlocks.push({ type: 'text', text: stripped });
    }

    protected ingestAssistantThinkingBlock(text: string): void {
        const last = this.transcriptBlocks[this.transcriptBlocks.length - 1];
        if (last?.type === 'thinking' && last.thinking) {
            const merged = mergeIncrementalStreamText(last.thinking, text);
            if (merged === last.thinking) {
                return;
            }
            this.transcriptBlocks[this.transcriptBlocks.length - 1] = { type: 'thinking', thinking: merged };
            return;
        }
        this.transcriptBlocks.push({ type: 'thinking', thinking: text });
    }

    protected upsertTranscriptToolBlock(block: ContentBlock): void {
        let resolved: ContentBlock = block;
        if (block.id) {
            for (const [index, live] of this.liveToolsByIndex) {
                if (live.id === block.id) {
                    const liveArgs = live.args.trim();
                    const incomingEmpty = !block.input || Object.keys(block.input).length === 0;
                    if (incomingEmpty && liveArgs && liveArgs !== '{}') {
                        try {
                            const parsed = JSON.parse(liveArgs) as Record<string, unknown>;
                            if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
                                resolved = { ...block, input: parsed };
                            } else {
                                this.preservedToolArgsById.set(block.id, liveArgs);
                            }
                        } catch {
                            // Keep partial streaming JSON so rebuildSegments can still extract paths.
                            this.preservedToolArgsById.set(block.id, liveArgs);
                        }
                    } else if (!incomingEmpty) {
                        this.preservedToolArgsById.delete(block.id);
                    }
                    this.liveToolsByIndex.delete(index);
                    break;
                }
            }
        }
        const index = this.transcriptBlocks.findIndex(entry =>
            (entry.type === 'tool_use' || entry.type === 'server_tool_use') && entry.id === resolved.id);
        if (index >= 0) {
            this.transcriptBlocks[index] = resolved;
            return;
        }
        this.transcriptBlocks.push(resolved);
    }

    protected consolidateTranscriptText(text: string): void {
        let replaced = false;
        this.transcriptBlocks = this.transcriptBlocks.flatMap(block => {
            if (block.type === 'text') {
                if (!replaced) {
                    replaced = true;
                    return [{ type: 'text', text }];
                }
                return [];
            }
            return [block];
        });
        if (!replaced) {
            this.transcriptBlocks.unshift({ type: 'text', text });
        }
    }

    protected isInlineTextContinuation(existing: string, incoming: string): boolean {
        return incoming.startsWith(' ')
            || (!incoming.includes('\n\n') && incoming.length <= 96);
    }

    protected rebuildSegments(): void {
        const segments: QaapAgentMessageSegment[] = [];
        let pendingText = '';
        let pendingThinking = '';

        const flushText = (): void => {
            const normalized = collapseConsecutiveDuplicateParagraphs(pendingText.trim());
            if (normalized) {
                segments.push({ type: 'text', content: normalized });
            }
            pendingText = '';
        };
        const flushThinking = (): void => {
            const normalized = pendingThinking.trim();
            if (normalized) {
                segments.push({ type: 'thinking', content: normalized });
            }
            pendingThinking = '';
        };

        for (const block of this.transcriptBlocks) {
            switch (block.type) {
                case 'text':
                    // Adjacent text blocks are distinct segments (ingest already merged token deltas).
                    pendingText = pendingText
                        ? joinDistinctTextSegments(pendingText, block.text ?? '')
                        : (block.text ?? '');
                    break;
                case 'thinking':
                    flushText();
                    pendingThinking = pendingThinking
                        ? mergeIncrementalStreamText(pendingThinking, block.thinking ?? '')
                        : (block.thinking ?? '');
                    break;
                case 'redacted_thinking':
                    flushText();
                    pendingThinking = pendingThinking
                        ? mergeIncrementalStreamText(pendingThinking, block.data ?? '')
                        : (block.data ?? '');
                    break;
                case 'tool_use':
                case 'server_tool_use':
                    flushText();
                    flushThinking();
                    if (block.id && block.name) {
                        segments.push(this.buildToolSegment(
                            block.id,
                            block.name,
                            this.resolveToolArgsJson(block.id, block.input),
                        ));
                    }
                    break;
                default:
                    break;
            }
        }
        flushText();
        flushThinking();

        if (this.liveThinking.trim()) {
            segments.push({ type: 'thinking', content: this.liveThinking.trim() });
        }
        if (this.liveText) {
            const last = segments[segments.length - 1];
            if (last?.type === 'text') {
                const merged = mergeIncrementalStreamText(last.content, this.liveText);
                if (merged !== last.content) {
                    segments[segments.length - 1] = { type: 'text', content: merged };
                }
            } else {
                const normalized = collapseConsecutiveDuplicateParagraphs(this.liveText.trim());
                if (normalized) {
                    segments.push({ type: 'text', content: normalized });
                }
            }
        }

        const snapshotToolIds = new Set(
            this.transcriptBlocks
                .filter(block => block.type === 'tool_use' || block.type === 'server_tool_use')
                .map(block => block.id)
                .filter((id): id is string => !!id),
        );
        const liveToolIndexes = [...this.liveToolsByIndex.keys()].sort((a, b) => a - b);
        for (const blockIndex of liveToolIndexes) {
            const live = this.liveToolsByIndex.get(blockIndex);
            if (!live || snapshotToolIds.has(live.id)) {
                continue;
            }
            segments.push(this.buildToolSegment(live.id, live.name, live.args.trim() || '{}'));
        }

        this.builtSegments = dedupeAgentMessageTextSegments(segments);
        this.segmentsStale = false;
        this.toolsById.clear();
        for (let index = 0; index < this.builtSegments.length; index++) {
            const segment = this.builtSegments[index];
            if (segment.type === 'tool') {
                this.toolsById.set(segment.toolUseId, index);
            }
        }
    }

    protected resolveToolArgsJson(toolUseId: string, input: Record<string, unknown> | undefined): string {
        if (input && Object.keys(input).length > 0) {
            return JSON.stringify(input);
        }
        const preserved = this.preservedToolArgsById.get(toolUseId);
        if (preserved?.trim()) {
            return preserved.trim();
        }
        return '{}';
    }

    protected buildToolSegment(toolUseId: string, name: string, args: string): QaapAgentMessageSegment {
        const normalizedName = normalizeQaiqToolName(name);
        const parentToolUseId = this.toolParentById.get(toolUseId);
        const resultState = this.toolResults.get(toolUseId);
        if (resultState) {
            return {
                type: 'tool',
                toolUseId,
                name: normalizedName,
                args,
                finished: true,
                result: resultState.isError ? `Error: ${resultState.result}` : resultState.result,
                ...(parentToolUseId ? { parentToolUseId } : {}),
            };
        }
        return {
            type: 'tool',
            toolUseId,
            name: normalizedName,
            args,
            finished: false,
            ...(parentToolUseId ? { parentToolUseId } : {}),
        };
    }
}

/**
 * Merge streaming assistant/thinking text: append token deltas, adopt cumulative snapshots,
 * skip exact duplicates and shorter replays.
 */
export function mergeIncrementalStreamText(existing: string, incoming: string): string {
    if (!incoming) {
        return existing;
    }
    if (!existing) {
        return incoming;
    }
    if (incoming === existing) {
        return existing;
    }
    if (incoming === existing + existing) {
        return existing;
    }
    if (incoming.startsWith(existing)) {
        return incoming;
    }
    if (existing.startsWith(incoming)) {
        return existing;
    }
    return existing + incoming;
}

/**
 * Join two adjacent text segments of one turn. Cumulative snapshots and exact repeats merge; a
 * distinct segment starts a new paragraph, so `asked.` + `I will read` never fuses into `asked.I`.
 * Token deltas that carry their own whitespace still concatenate as-is.
 */
export function joinDistinctTextSegments(existing: string, incoming: string): string {
    if (!incoming) {
        return existing;
    }
    if (!existing) {
        return incoming;
    }
    if (incoming.startsWith(existing)) {
        return incoming;
    }
    if (existing.endsWith(incoming) && incoming.trim().length >= 32) {
        return existing;
    }
    if (/\s$/.test(existing) || /^\s/.test(incoming)) {
        return existing + incoming;
    }
    return `${existing}\n\n${incoming}`;
}

const REPEATED_FAILURE_PARAGRAPH_RE = /\bstopped:\s*repeated tool failures\b|\bfailed \d+ times with\b/i;

/**
 * Drop a failure paragraph (`Stopped: repeated tool failures…`, `X failed 3 times with…`) when the
 * same paragraph already appears earlier in the turn, so one failure is shown once per turn.
 */
export function dropRepeatedFailureParagraphs(chunk: string, priorText: string): string {
    let prior: Set<string> | undefined;
    return dropSeenFailureParagraphs(chunk, paragraph => (prior ??= new Set(splitParagraphs(priorText))).has(paragraph));
}

function splitParagraphs(text: string): string[] {
    return text.split(/\n\n+/).map(part => part.trim()).filter(Boolean);
}

function dropSeenFailureParagraphs(chunk: string, seenBefore: (paragraph: string) => boolean): string {
    if (!REPEATED_FAILURE_PARAGRAPH_RE.test(chunk)) {
        // No failure to look up: the text of the whole turn does not have to be split.
        return chunk.split(/\n\n+/).map(part => part.trim()).filter(Boolean).join('\n\n');
    }
    const inChunk = new Set<string>();
    const kept: string[] = [];
    for (const paragraph of chunk.split(/\n\n+/).map(part => part.trim()).filter(Boolean)) {
        if (REPEATED_FAILURE_PARAGRAPH_RE.test(paragraph) && (inChunk.has(paragraph) || seenBefore(paragraph))) {
            continue;
        }
        inChunk.add(paragraph);
        kept.push(paragraph);
    }
    return kept.join('\n\n');
}

/** Collapse exact back-to-back repetition inside one text block (e.g. `hola…hola…` with no separator). */
export function collapseExactRepeatedText(text: string): string {
    let normalized = text.trim();
    while (normalized.length >= 2 && normalized.length % 2 === 0) {
        const half = normalized.length / 2;
        const first = normalized.slice(0, half);
        const second = normalized.slice(half);
        if (first !== second) {
            break;
        }
        normalized = first;
    }
    return normalized;
}

/** Remove back-to-back duplicate paragraphs inside one streamed text block. */
export function collapseConsecutiveDuplicateParagraphs(text: string): string {
    const paragraphs = text.split(/\n\n+/).map(part => part.trim()).filter(Boolean);
    if (paragraphs.length <= 1) {
        return collapseExactRepeatedText(text.trim());
    }
    const deduped: string[] = [];
    for (const paragraph of paragraphs) {
        if (deduped.length > 0 && deduped[deduped.length - 1] === paragraph) {
            continue;
        }
        deduped.push(paragraph);
    }
    return deduped.join('\n\n');
}

function collectTextFromTranscriptBlocks(blocks: readonly ContentBlock[]): string {
    const parts: string[] = [];
    for (const block of blocks) {
        if (block.type === 'text' && block.text?.trim()) {
            parts.push(block.text.trim());
        }
    }
    return parts.join('\n\n');
}

function paragraphAlreadyInPriorText(priorText: string, paragraph: string): boolean {
    if (!paragraph) {
        return true;
    }
    if (priorText === paragraph || priorText.endsWith(paragraph)) {
        return true;
    }
    return priorText.includes(paragraph) && priorText.split(/\n\n+/).some(part => part.trim() === paragraph);
}

/** Drop replayed paragraphs when QAIQ re-emits earlier prose after a tool call. */
export function stripLeadingParagraphsInPriorText(text: string, priorText: string): string | undefined {
    const trimmed = text.trim();
    if (!trimmed) {
        return undefined;
    }
    if (!priorText.trim()) {
        return trimmed;
    }
    return dropLeadingParagraphs(trimmed, paragraph => paragraphAlreadyInPriorText(priorText, paragraph));
}

function dropLeadingParagraphs(text: string, inPriorText: (paragraph: string) => boolean): string | undefined {
    const paragraphs = splitParagraphs(text);
    let index = 0;
    while (index < paragraphs.length && inPriorText(paragraphs[index])) {
        index += 1;
    }
    const remaining = paragraphs.slice(index);
    return remaining.length > 0 ? remaining.join('\n\n') : undefined;
}

/**
 * The prose kept so far by {@link dedupeAgentMessageTextSegments}, indexed so that each new segment is checked without
 * reading all of it again. Only the last text segment can still change; every text in it is trimmed and not empty.
 */
class KeptAgentText {

    protected readonly closedTexts = new Set<string>();
    protected readonly closedParagraphs = new Set<string>();
    protected openText: string | undefined;
    protected openParagraphs = new Set<string>();

    get empty(): boolean {
        return this.openText === undefined;
    }

    hasText(text: string): boolean {
        return this.openText === text || this.closedTexts.has(text);
    }

    hasParagraph(paragraph: string): boolean {
        return this.openParagraphs.has(paragraph) || this.closedParagraphs.has(paragraph);
    }

    /**
     * A paragraph of the kept prose, or the end of it. A paragraph holds no blank line, so as an ending it lies inside
     * the last text.
     */
    repeats(paragraph: string): boolean {
        return this.hasParagraph(paragraph) || (this.openText?.endsWith(paragraph) ?? false);
    }

    /** A new text segment; the one before it cannot change any more. */
    start(text: string): void {
        if (this.openText !== undefined) {
            this.closedTexts.add(this.openText);
            this.openParagraphs.forEach(paragraph => this.closedParagraphs.add(paragraph));
        }
        this.openText = text;
        this.openParagraphs = new Set(splitParagraphs(text));
    }

    /** The last text segment became `text`. */
    replaceLast(text: string): void {
        if (this.openText !== undefined && text.startsWith(`${this.openText}\n\n`)) {
            splitParagraphs(text.slice(this.openText.length + 2)).forEach(paragraph => this.openParagraphs.add(paragraph));
        } else {
            this.openParagraphs = new Set(splitParagraphs(text));
        }
        this.openText = text;
    }
}

/** Collapse replayed text segments while preserving tool/thinking order. */
export function dedupeAgentMessageTextSegments(
    segments: readonly QaapAgentMessageSegment[],
): QaapAgentMessageSegment[] {
    const result: QaapAgentMessageSegment[] = [];
    const kept = new KeptAgentText();

    for (const segment of segments) {
        if (segment.type !== 'text') {
            result.push(segment);
            continue;
        }

        let chunk = collapseExactRepeatedText(collapseConsecutiveDuplicateParagraphs(segment.content.trim()));
        if (!chunk) {
            continue;
        }

        if (!kept.empty) {
            chunk = dropLeadingParagraphs(chunk.trim(), paragraph => kept.repeats(paragraph)) ?? '';
        }
        chunk = dropSeenFailureParagraphs(chunk.trim(), paragraph => kept.hasParagraph(paragraph));
        if (!chunk) {
            continue;
        }

        const last = result[result.length - 1];
        if (last?.type === 'text') {
            const joined = joinDistinctTextSegments(last.content, chunk);
            if (joined !== last.content) {
                result[result.length - 1] = { type: 'text', content: joined };
                kept.replaceLast(joined);
            }
            continue;
        }

        if (kept.hasText(chunk)) {
            continue;
        }

        result.push({ type: 'text', content: chunk });
        kept.start(chunk);
    }

    return result;
}

/** Session bootstrap / retry envelopes — safe to drop from process logs and display text. */
export function isQaiqStreamSystemInitEnvelope(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    return (value as StreamMessageEnvelope).type === 'system';
}

/** NDJSON envelopes that carry session metadata, not user-visible assistant text. */
export function isQaiqStreamMetadataEnvelope(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const envelope = value as StreamMessageEnvelope;
    const type = envelope.type;
    if (type === 'system' || type === 'stream_event') {
        return true;
    }
    if (type === 'result' && !envelope.is_error) {
        return true;
    }
    return false;
}

/**
 * Strip only QAIQ system init/retry lines from agent stdout before transcript parsing.
 * Unlike {@link filterQaiqStreamMetadataLines}, keeps stream_event deltas and result text.
 */
export function filterQaiqStreamProcessLogLines(chunk: string): string {
    if (!chunk) {
        return '';
    }
    const lines = chunk.split('\n');
    const kept = lines.filter(line => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) {
            return true;
        }
        try {
            return !isQaiqStreamSystemInitEnvelope(JSON.parse(trimmed));
        } catch {
            return true;
        }
    });
    return kept.join('\n');
}

/** Drop QAIQ / Claude Code stream-json metadata lines from stdout chunks. */
export function filterQaiqStreamMetadataLines(chunk: string): string {
    if (!chunk) {
        return '';
    }
    const lines = chunk.split('\n');
    const kept = lines.filter(line => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) {
            return true;
        }
        try {
            return !isQaiqStreamMetadataEnvelope(JSON.parse(trimmed));
        } catch {
            return true;
        }
    });
    return kept.join('\n');
}

/** Claude Code renderers expect canonical tool ids (e.g. `Bash`, `Read`). */
const QAIQ_TOOL_NAME_MAP = new Map<string, string>([
    ['bash', 'Bash'],
    ['read', 'Read'],
    ['edit', 'Edit'],
    ['write', 'Write'],
    ['grep', 'Grep'],
    ['glob', 'Glob'],
]);

/** Claude Code renderers expect canonical tool ids (e.g. `Bash`, `Read`). */
export function normalizeQaiqToolName(name: string): string {
    return QAIQ_TOOL_NAME_MAP.get(name.toLowerCase()) ?? name;
}
