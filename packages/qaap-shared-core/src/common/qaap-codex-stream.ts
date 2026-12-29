// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMessageSegment } from './qaap-qaiq-stream';
import { buildQaapCodexFileChangeToolArgs, type QaapCodexFileUpdateChange } from './qaap-codex-file-change';
import { normalizeQaiqToolName } from './qaap-qaiq-stream';
import type { QaapAgentContextUsage } from './qaap-agent-context-usage';
import { segmentsToTraceEvents, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/**
 * The error text of a top-level Codex failure event: `{"type":"error","message":…}` or `{"type":"turn.failed","error":{…}}`.
 * Items (command output, tool results) are never failures of the turn. A `Reconnecting…` notice is retried by Codex itself.
 */
export function readCodexTopLevelErrorText(envelope: {
    readonly type?: string;
    readonly message?: string;
    readonly error?: { readonly message?: string };
}): string | undefined {
    if (envelope.type !== 'error' && envelope.type !== 'turn.failed') {
        return undefined;
    }
    const text = (envelope.message ?? envelope.error?.message ?? '').trim();
    return text && !/^reconnecting\b/i.test(text) ? text : undefined;
}

interface CodexStreamItem {
    readonly id?: string;
    readonly type?: string;
    readonly item_type?: string;
    readonly text?: string;
    readonly command?: string;
    readonly tool?: string;
    readonly status?: string;
    readonly output?: string;
    /** Codex command_execution primary stdout/stderr payload (ThreadItem API). */
    readonly aggregated_output?: string;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly prompt?: string;
    readonly parent_id?: string;
    readonly parent_tool_use_id?: string;
    /** `file_change`: the files the patch touched. */
    readonly changes?: readonly QaapCodexFileUpdateChange[];
    /** `mcp_tool_call`: the MCP server (`tool` is the tool name), its JSON arguments, and the call's outcome. */
    readonly server?: string;
    readonly arguments?: unknown;
    readonly result?: CodexMcpToolCallResult | null;
    readonly error?: { readonly message?: string } | null;
}

/** `mcp_tool_call` result: the content parts the MCP tool returned, or its structured content. */
interface CodexMcpToolCallResult {
    readonly content?: readonly { readonly type?: string; readonly text?: string }[];
    readonly structured_content?: unknown;
}

interface CodexStreamEvent {
    readonly type?: string;
    readonly parent_id?: string;
    readonly parent_tool_use_id?: string;
    readonly item?: CodexStreamItem;
    readonly msg?: {
        readonly type?: string;
        readonly content?: string;
    };
    readonly error?: { readonly message?: string };
    readonly usage?: {
        readonly input_tokens?: number;
        readonly output_tokens?: number;
        readonly cached_input_tokens?: number;
    };
}

/**
 * Incrementally parses {@code codex exec --json} NDJSON into chat segments.
 */
export class QaapCodexStreamAccumulator {
    protected buffer = '';
    protected segments: QaapAgentMessageSegment[] = [];
    protected readonly itemsById = new Map<string, number>();
    protected readonly toolParentById = new Map<string, string>();
    protected activeParentToolUseId: string | undefined;
    protected jsonEvents = 0;
    protected turnUsage: QaapAgentContextUsage | undefined;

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

    getDisplayText(): string {
        const parts: string[] = [];
        for (const segment of this.segments) {
            if (segment.type === 'text' && segment.content.trim()) {
                parts.push(segment.content.trim());
            } else if (segment.type === 'thinking' && segment.content.trim()) {
                parts.push(`[thinking] ${segment.content.trim()}`);
            } else if (segment.type === 'tool') {
                parts.push(`[tool ${segment.finished ? 'done' : 'running'}] ${segment.name}`);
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
        let envelope: CodexStreamEvent;
        try {
            envelope = JSON.parse(line) as CodexStreamEvent;
        } catch {
            return;
        }
        this.jsonEvents += 1;
        this.captureUsage(envelope);
        this.captureParentContext(envelope);
        if (envelope.msg?.type === 'text' && envelope.msg.content?.trim()) {
            this.appendText(envelope.msg.content);
            return;
        }
        const topLevelError = readCodexTopLevelErrorText(envelope);
        if (topLevelError) {
            this.appendText(`\n\n**Error:** ${topLevelError}`);
            return;
        }
        if (envelope.error?.message?.trim()) {
            this.appendText(`\n\n**Error:** ${envelope.error.message.trim()}`);
            return;
        }
        const eventType = envelope.type ?? '';
        const item = envelope.item;
        if (!item) {
            return;
        }
        const itemType = item.type ?? item.item_type ?? '';
        const itemId = item.id ?? `codex-${this.segments.length}`;
        this.captureParentContext(envelope, item);
        if (eventType === 'item.started' || (eventType === 'item.updated' && item.status === 'in_progress')) {
            this.consumeItemStarted(itemId, itemType, item);
            return;
        }
        if (eventType === 'item.completed' || eventType === 'item.updated') {
            this.consumeItemCompleted(itemId, itemType, item);
        }
    }

    protected captureUsage(envelope: CodexStreamEvent): void {
        if (envelope.type !== 'turn.completed' || !envelope.usage) {
            return;
        }
        const reportedInput = Math.max(0, envelope.usage.input_tokens ?? 0);
        const cacheReadInputTokens = Math.min(reportedInput, Math.max(0, envelope.usage.cached_input_tokens ?? 0));
        const inputTokens = reportedInput - cacheReadInputTokens;
        const outputTokens = Math.max(0, envelope.usage.output_tokens ?? 0);
        if (inputTokens + outputTokens + cacheReadInputTokens === 0) {
            return;
        }
        this.turnUsage = {
            inputTokens,
            outputTokens,
            ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
        };
    }

    protected captureParentContext(envelope: CodexStreamEvent, item?: CodexStreamItem): void {
        const parentFromEvent = resolveCodexParentToolUseId(envelope.parent_tool_use_id ?? envelope.parent_id);
        if (parentFromEvent) {
            this.activeParentToolUseId = parentFromEvent;
        }
        const parentFromItem = resolveCodexParentToolUseId(item?.parent_tool_use_id ?? item?.parent_id);
        if (parentFromItem) {
            this.activeParentToolUseId = parentFromItem;
        }
    }

    protected consumeItemStarted(itemId: string, itemType: string, item: CodexStreamItem): void {
        if (isCodexCollabItem(itemType)) {
            this.consumeCollabItem(itemId, itemType, item, false);
            return;
        }
        if (isCodexReasoningItem(itemType)) {
            if (item.text?.trim()) {
                this.appendThinking(item.text);
            }
            return;
        }
        if (isCodexToolItem(itemType) && !isCodexUnnamedToolItem(itemType, item)) {
            const name = classifyCodexToolName(itemType, item);
            const args = buildCodexToolArgs(itemType, item);
            this.upsertTool(itemId, name, args, false);
        }
    }

    protected consumeItemCompleted(itemId: string, itemType: string, item: CodexStreamItem): void {
        if (isCodexCollabItem(itemType)) {
            this.consumeCollabItem(itemId, itemType, item, true);
            return;
        }
        if (isCodexMessageItem(itemType)) {
            if (item.text?.trim()) {
                this.appendText(joinCodexMessageItemText(this.segments[this.segments.length - 1], item.text));
            }
            return;
        }
        if (isCodexReasoningItem(itemType)) {
            if (item.text?.trim()) {
                this.appendThinking(item.text);
            }
            return;
        }
        if (isCodexToolItem(itemType) && !isCodexUnnamedToolItem(itemType, item)) {
            const name = classifyCodexToolName(itemType, item);
            const args = buildCodexToolArgs(itemType, item);
            const result = extractCodexToolResult(itemType, item);
            this.upsertTool(itemId, name, args, true, result, isCodexToolError(itemType, item));
        }
    }

    protected appendText(text: string): void {
        if (!text) {
            return;
        }
        const last = this.segments[this.segments.length - 1];
        if (last?.type === 'text') {
            this.segments[this.segments.length - 1] = { type: 'text', content: last.content + text };
            return;
        }
        this.segments.push({ type: 'text', content: text });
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

    protected consumeCollabItem(
        itemId: string,
        itemType: string,
        item: CodexStreamItem,
        finished: boolean,
    ): void {
        const collabTool = (item.tool ?? itemType).toLowerCase();
        const args = buildCodexToolArgs(itemType, item);
        if (isCodexCollabSpawnTool(collabTool)) {
            this.upsertTool(itemId, 'Agent', args, finished);
            this.activeParentToolUseId = itemId;
            return;
        }
        if (isCodexCollabCloseTool(collabTool)) {
            this.upsertTool(itemId, 'Task', args, finished);
            if (finished) {
                this.activeParentToolUseId = undefined;
            }
            return;
        }
        this.upsertTool(itemId, 'Agent', args, finished);
    }

    protected upsertTool(
        toolUseId: string,
        name: string,
        args: string,
        finished: boolean,
        result?: string,
        error?: boolean,
    ): void {
        let parentToolUseId = this.toolParentById.get(toolUseId);
        if (!parentToolUseId && this.activeParentToolUseId && this.activeParentToolUseId !== toolUseId) {
            parentToolUseId = this.activeParentToolUseId;
            this.toolParentById.set(toolUseId, parentToolUseId);
        }
        const existingIndex = this.itemsById.get(toolUseId);
        const segment: QaapAgentMessageSegment = {
            type: 'tool',
            toolUseId,
            name,
            args,
            finished,
            ...(result !== undefined ? { result } : {}),
            ...(error ? { error: true } : {}),
            ...(parentToolUseId ? { parentToolUseId } : {}),
        };
        if (existingIndex !== undefined) {
            this.segments[existingIndex] = segment;
            return;
        }
        this.itemsById.set(toolUseId, this.segments.length);
        this.segments.push(segment);
    }
}

/**
 * Text of a completed `agent_message` item, prefixed with a paragraph break when it follows another
 * text run. Codex emits one item per assistant message, so two messages with no tool between them
 * would otherwise run together ("...solicitados.Añadida..."). Streamed token chunks never pass here.
 */
export function joinCodexMessageItemText(previous: { readonly type: string } | undefined, text: string): string {
    return previous?.type === 'text' ? `\n\n${text}` : text;
}

function isCodexMessageItem(itemType: string): boolean {
    return itemType === 'agent_message' || itemType === 'assistant_message';
}

function isCodexReasoningItem(itemType: string): boolean {
    return itemType === 'reasoning' || itemType === 'reasoning_text';
}

function isCodexToolItem(itemType: string): boolean {
    return itemType === 'command_execution'
        || itemType === 'shell_command'
        || itemType === 'file_change'
        || itemType === 'apply_patch'
        || itemType === 'mcp_tool_call'
        || itemType === 'web_search'
        || itemType === 'tool_call';
}

/** Since 0.180 Codex announces each call also as a bare `tool_call` (`exec`), with nothing in it: the call itself follows as an item of its own. */
function isCodexUnnamedToolItem(itemType: string, item: { readonly tool?: string; readonly command?: string; readonly text?: string; readonly output?: string }): boolean {
    return itemType === 'tool_call' && (!item.tool?.trim() || item.tool === 'exec') && ![item.command, item.text, item.output].some(value => typeof value === 'string' && value.trim());
}

function isCodexCollabItem(itemType: string): boolean {
    return itemType === 'collab_tool_call';
}

function isCodexCollabSpawnTool(tool: string): boolean {
    return tool === 'spawn_agent' || tool.includes('spawn');
}

function isCodexCollabCloseTool(tool: string): boolean {
    return tool === 'close_agent' || tool.includes('close');
}

function resolveCodexParentToolUseId(value: string | undefined): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function readCodexText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isCodexJsonObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && !!value && !Array.isArray(value);
}

function classifyCodexToolName(itemType: string, item: CodexStreamItem): string {
    if (itemType === 'command_execution' || itemType === 'shell_command') {
        return 'Bash';
    }
    if (itemType === 'mcp_tool_call') {
        // Claude Code's naming, so the transcript recognises MCP calls and delegation tools alike.
        const server = readCodexText(item.server);
        const tool = readCodexText(item.tool);
        return server && tool ? `mcp__${server}__${tool}` : 'mcp_tool_call';
    }
    if (itemType === 'file_change' || itemType === 'apply_patch') {
        return 'Edit';
    }
    if (itemType === 'web_search') {
        return 'WebSearch';
    }
    return normalizeQaiqToolName(itemType.replace(/_/g, ' '));
}

function buildCodexToolArgs(itemType: string, item: CodexStreamItem): string {
    if (itemType === 'file_change' || itemType === 'apply_patch') {
        const fileArgs = buildQaapCodexFileChangeToolArgs(itemType, item.changes);
        if (fileArgs) {
            return fileArgs;
        }
    }
    if (itemType === 'mcp_tool_call' && isCodexJsonObject(item.arguments)) {
        return JSON.stringify(item.arguments);
    }
    if (item.command?.trim()) {
        return JSON.stringify({ command: item.command.trim() });
    }
    if (item.text?.trim()) {
        return JSON.stringify({ detail: item.text.trim() });
    }
    return JSON.stringify({ type: itemType });
}

/** True when a finished tool call failed: an MCP call with an `error` object. */
function isCodexToolError(itemType: string, item: CodexStreamItem): boolean {
    return itemType === 'mcp_tool_call' && !!item.error;
}

function extractCodexToolResult(itemType: string, item: CodexStreamItem): string | undefined {
    if (itemType === 'mcp_tool_call') {
        return extractCodexMcpResult(item);
    }
    // Codex ThreadItem `command_execution` stores stdout/stderr in
    // `aggregated_output` (see @theia/ai-codex CommandExecutionItem). Older /
    // alternate envelopes may still use output|stdout|stderr.
    const output = item.aggregated_output ?? item.output ?? item.stdout ?? item.stderr;
    return typeof output === 'string' && output.trim() ? output.trim() : undefined;
}

/**
 * The outcome of an MCP call: the error message when it failed, else the text parts of its result
 * (one per line), else its structured content as JSON.
 */
function extractCodexMcpResult(item: CodexStreamItem): string | undefined {
    const errorMessage = readCodexText(item.error?.message);
    if (errorMessage) {
        return errorMessage;
    }
    const content = item.result?.content;
    const text = Array.isArray(content)
        ? content.map(part => readCodexText(part?.text)).filter((part): part is string => part !== undefined).join('\n')
        : '';
    if (text) {
        return text;
    }
    const structured = item.result?.structured_content;
    return structured ? JSON.stringify(structured) : undefined;
}
