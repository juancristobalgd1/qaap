// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { unwrapShellCommand } from './qaap-shell-command';
import { QaapTextMemo } from '@theia/qaap-adapters/lib/common/qaap-text-memo';
import { parseComposerGitActionDisplayMarker } from './qaap-composer-git-action-display';
import type { QaapGitCommitWorkflowAction } from './qaap-git-review';
import type { QaapAgentMessageSegment } from './qaap-qaiq-stream';
import { traceEventsToSegments, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/**
 * Coarse git activity kind for Work Hub sidebar glyphs (distinct from PR lifecycle).
 * Prefer the newest matching signal in the conversation.
 */
export type QaapSidebarGitActionKind = 'push' | 'commit' | 'branch' | 'changes';

/** Denormalized list-row metrics derived from conversation messages (Work Hub / SSE). */
export interface QaapAgentConversationListMetrics {
    /** True when the thread ran a `git` command or is linked to a pull request (Work Hub inbox). */
    readonly hasGitOperation?: boolean;
    /**
     * Best-effort last git workflow / CLI kind for sidebar icons
     * (push / commit / branch / local changes — not PR state).
     */
    readonly lastGitActionKind?: QaapSidebarGitActionKind;
    /** Human-readable in-flight status, e.g. "Searching" or "Running bash". */
    readonly activityLabel?: string;
    readonly linesAdded?: number;
    readonly linesRemoved?: number;
    /** Epoch ms when the current streaming turn started (last user message). */
    readonly turnStartedAt?: number;
    /** Completed steps in the current streaming turn (tool uses + early-phase estimate). */
    readonly turnProgressCurrent?: number;
    /** Total steps in the current streaming turn. */
    readonly turnProgressTotal?: number;
    /** Duration of the last completed agent turn in milliseconds. */
    readonly lastTurnDurationMs?: number;
}

/** Minimum step count shown while streaming before any tool call appears. */
const STREAMING_TURN_FALLBACK_TOTAL = 6;

export interface QaapAgentConversationListMetricsInput {
    readonly status: 'idle' | 'streaming' | 'settled' | 'failed';
    readonly messages: ReadonlyArray<{
        readonly role: 'user' | 'agent';
        readonly content: string;
        readonly createdAt: number;
        readonly runFinishedAt?: number;
        readonly traceEvents?: ReadonlyArray<QaapTranscriptTraceEventDTO>;
        readonly segments?: ReadonlyArray<QaapAgentMessageSegment>;
    }>;
}

/** Detects shell/tool text that invokes the `git` CLI (not substrings like "github"). */
export function textInvokesGit(text: string): boolean {
    if (!text.trim()) {
        return false;
    }
    if (!/\bgit\b/i.test(text)) {
        return false;
    }
    if (/(?:^|[\s;&|`'"(]|&&|\|\|)git(?:\s|$|[\s;&|`'")])/i.test(text)) {
        return true;
    }
    return /["']command["']\s*:\s*["'][^"']*\bgit\s/i.test(text);
}

export function conversationMessagesHaveGitOperation(
    messages: QaapAgentConversationListMetricsInput['messages'],
): boolean {
    for (const message of messages) {
        if (message.role === 'user' && textInvokesGit(message.content)) {
            return true;
        }
        for (const text of collectMessageTexts(message)) {
            if (textInvokesGit(text)) {
                return true;
            }
        }
    }
    return false;
}

/** Map a composer Commit & Push workflow action onto a sidebar glyph kind. */
export function sidebarGitActionKindFromWorkflow(
    action: QaapGitCommitWorkflowAction,
): QaapSidebarGitActionKind {
    switch (action) {
        case 'commit-push':
        case 'create-branch-commit-push':
        case 'commit-create-pr':
            return 'push';
        case 'create-branch-commit':
            return 'branch';
        case 'commit':
        default:
            return 'commit';
    }
}

/** Classify a free-form shell/tool string that invokes git into a sidebar glyph kind. */
export function sidebarGitActionKindFromText(text: string): QaapSidebarGitActionKind | undefined {
    if (!textInvokesGit(text)) {
        return undefined;
    }
    if (/\bgit\s+push\b/i.test(text) || /\bgh\s+pr\s+create\b/i.test(text)) {
        return 'push';
    }
    if (/\bgit\s+commit\b/i.test(text)) {
        return 'commit';
    }
    if (/\bgit\s+(?:checkout\s+-b|switch\s+-c|branch\b)/i.test(text)) {
        return 'branch';
    }
    return 'changes';
}

/**
 * Newest composer git-action marker or git CLI invocation in the thread.
 * Used by the sessions sidebar so rows can show branch/commit/push icons — not only PR.
 *
 * Only executed actions count: composer markers and tool-call arguments. Prose, thinking
 * and tool output are ignored so "you can now `git push`" or a README that mentions
 * `git commit` never shows the row as pushed / committed.
 */
export function resolveLastSidebarGitActionKind(
    messages: QaapAgentConversationListMetricsInput['messages'],
): QaapSidebarGitActionKind | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        const segments = resolveMetricMessageSegments(message);
        for (let segmentIndex = segments.length - 1; segmentIndex >= 0; segmentIndex -= 1) {
            const segment = segments[segmentIndex];
            if (segment.type !== 'tool') {
                continue;
            }
            const fromTool = sidebarGitActionKindFromText(segment.args ?? '');
            if (fromTool) {
                return fromTool;
            }
        }
        if (message.role === 'user') {
            const marker = parseComposerGitActionDisplayMarker(message.content);
            if (marker && marker.status !== 'failed') {
                return sidebarGitActionKindFromWorkflow(marker.action);
            }
        }
    }
    return undefined;
}

interface CachedConversationListMetrics {
    readonly fingerprint: string;
    readonly metrics: QaapAgentConversationListMetrics;
}

/** Metrics per conversation messages array; the list re-reads every conversation on each update. */
const conversationListMetricsCache = new WeakMap<object, CachedConversationListMetrics>();

/**
 * Cheap fingerprint of the inputs the metrics read: status, message count and, per message, role, time, content
 * length and the trace/segment counts. Parsing the diff stats from the text is what costs; this is a linear scan
 * of small fields only.
 */
function conversationListMetricsFingerprint(input: QaapAgentConversationListMetricsInput): string {
    let fingerprint = `${input.status}|${input.messages.length}`;
    for (const message of input.messages) {
        fingerprint += `|${message.role}${message.createdAt}:${message.content.length}:${message.traceEvents?.length ?? 0}:${message.segments?.length ?? 0}`;
        // A tool segment gets its result (where the diff stats are) filled in place, without a new segment.
        for (const segment of (message.segments ?? []) as ReadonlyArray<{ readonly content?: string; readonly result?: string; readonly args?: string }>) {
            fingerprint += `,${segment.content?.length ?? 0}.${segment.result?.length ?? 0}.${segment.args?.length ?? 0}`;
        }
    }
    return fingerprint;
}

/**
 * Conversation list metrics, memoized per messages array. The same array with an unchanged fingerprint returns the
 * same object; a new or changed message recomputes. Callers must treat the result as read-only.
 */
export function buildConversationListMetrics(
    input: QaapAgentConversationListMetricsInput,
): QaapAgentConversationListMetrics {
    // A streaming turn changes in place (trace events, tool results): only settled conversations are cached, and
    // they are what makes a list expensive.
    if (input.status === 'streaming') {
        return computeConversationListMetrics(input);
    }
    const fingerprint = conversationListMetricsFingerprint(input);
    const cached = conversationListMetricsCache.get(input.messages);
    if (cached?.fingerprint === fingerprint) {
        return cached.metrics;
    }
    const metrics = computeConversationListMetrics(input);
    conversationListMetricsCache.set(input.messages, { fingerprint, metrics });
    return metrics;
}

function computeConversationListMetrics(
    input: QaapAgentConversationListMetricsInput,
): QaapAgentConversationListMetrics {
    const turnMessages = sliceLastTurnMessages(input.messages);
    const diff = aggregateDiffStats(input.messages);
    const lastGitActionKind = resolveLastSidebarGitActionKind(input.messages);
    const hasGitOperation = conversationMessagesHaveGitOperation(input.messages) || !!lastGitActionKind
        ? true
        : undefined;
    if (input.status === 'streaming') {
        const turnProgress = resolveConversationTurnProgress(turnMessages);
        return {
            ...diff,
            hasGitOperation,
            ...(lastGitActionKind ? { lastGitActionKind } : {}),
            turnStartedAt: findLastUserMessage(input.messages)?.createdAt,
            activityLabel: resolveStreamingActivityLabel(turnMessages),
            ...turnProgress,
        };
    }
    return {
        ...diff,
        hasGitOperation,
        ...(lastGitActionKind ? { lastGitActionKind } : {}),
        lastTurnDurationMs: resolveLastTurnDurationMs(input.messages),
    };
}

/** Best-effort parse of git / agent summaries into line counts. */
export function parseDiffStatsFromText(text: string): { readonly added: number; readonly removed: number } | undefined {
    // One cheap scan first: almost no tool output holds a summary, and the patterns below re-read long logs many times.
    if (!/insertion|deletion|\+\s*\d{1,6}\s*[-–−]\s*\d/i.test(text)) {
        return undefined;
    }
    const normalized = text.replace(/\s+/g, ' ');
    if (!normalized.trim()) {
        return undefined;
    }

    const combined = normalized.match(
        /(\d+)\s+insertions?\([^)]*\)[^.]*?(\d+)\s+deletions?\([^)]*\)/i,
    );
    if (combined) {
        return { added: parseInt(combined[1], 10), removed: parseInt(combined[2], 10) };
    }

    const cursorStyle = normalized.match(/\+\s*(\d{1,6})\s*[-–−]\s*(\d{1,6})/);
    if (cursorStyle) {
        return { added: parseInt(cursorStyle[1], 10), removed: parseInt(cursorStyle[2], 10) };
    }

    const insertion = normalized.match(/(\d+)\s+insertions?\(\+\)/i)
        ?? normalized.match(/(\d+)\s+insertion(?:s)?(?!\s*\()/i);
    const deletion = normalized.match(/(\d+)\s+deletions?\(-\)/i)
        ?? normalized.match(/(\d+)\s+deletion(?:s)?(?!\s*\()/i);
    if (insertion || deletion) {
        return {
            added: insertion ? parseInt(insertion[1], 10) : 0,
            removed: deletion ? parseInt(deletion[1], 10) : 0,
        };
    }

    return undefined;
}

function pickToolArgString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
    for (const key of keys) {
        const value = args[key];
        if (typeof value === 'string') {
            return value;
        }
    }
    return undefined;
}

/** Line count for Edit/Write string payloads (trailing newline does not add an empty line). */
export function countToolArgTextLines(text: string): number {
    if (!text) {
        return 0;
    }
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = normalized.split('\n');
    if (parts.length > 1 && parts[parts.length - 1] === '') {
        return parts.length - 1;
    }
    return parts.length;
}

/**
 * Best-effort per-file +/- from Edit/Write tool args when the tool result has no
 * unified diff or git summary (common for Claude-style old_string/new_string edits).
 */
export function estimateToolArgFileDiffStats(
    argsJson: string | undefined,
): { readonly added: number; readonly removed: number } | undefined {
    const trimmed = argsJson?.trim();
    if (!trimmed || trimmed === '{}') {
        return undefined;
    }
    try {
        const args = JSON.parse(trimmed) as Record<string, unknown>;
        if (Array.isArray(args.edits)) {
            let added = 0;
            let removed = 0;
            let found = false;
            for (const entry of args.edits) {
                if (!entry || typeof entry !== 'object') {
                    continue;
                }
                const edit = entry as Record<string, unknown>;
                const oldText = pickToolArgString(edit, ['old_string', 'oldString', 'oldText', 'old_text']);
                const newText = pickToolArgString(edit, ['new_string', 'newString', 'newText', 'new_text']);
                if (oldText === undefined && newText === undefined) {
                    continue;
                }
                removed += countToolArgTextLines(oldText ?? '');
                added += countToolArgTextLines(newText ?? '');
                found = true;
            }
            if (found && (added > 0 || removed > 0)) {
                return { added, removed };
            }
        }
        const oldText = pickToolArgString(args, ['old_string', 'oldString', 'oldText', 'old_text']);
        const newText = pickToolArgString(args, ['new_string', 'newString', 'newText', 'new_text']);
        if (oldText !== undefined || newText !== undefined) {
            const added = countToolArgTextLines(newText ?? '');
            const removed = countToolArgTextLines(oldText ?? '');
            if (added > 0 || removed > 0) {
                return { added, removed };
            }
        }
        const content = pickToolArgString(args, ['content', 'contents', 'text', 'code']);
        if (content !== undefined) {
            const added = countToolArgTextLines(content);
            if (added > 0) {
                return { added, removed: 0 };
            }
        }
        return undefined;
    } catch {
        return undefined;
    }
}

function parseToolArgNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = parseInt(value, 10);
        return Number.isNaN(parsed) ? undefined : parsed;
    }
    return undefined;
}

/** True for file `Read` tools — not grep/glob/list. */
export function isPureReadToolName(toolName: string): boolean {
    const name = toolName.trim().toLowerCase();
    if (name.includes('grep') || name.includes('search') || name.includes('glob')
        || name.includes('list') || name === 'ls') {
        return false;
    }
    return name === 'read' || name.endsWith('_read') || /\bread\b/.test(name);
}

/** `L2505-2554` from Read-tool args (`offset` + `limit`, 1-based lines). */
export function formatReadToolLineRange(args: Record<string, unknown>): string | undefined {
    const offset = parseToolArgNumber(args.offset);
    const limit = parseToolArgNumber(args.limit);
    if (offset !== undefined && limit !== undefined && limit > 0) {
        return `L${offset}-${offset + limit - 1}`;
    }
    if (offset !== undefined) {
        return `L${offset}`;
    }
    if (limit !== undefined && limit > 0) {
        return `L1-${limit}`;
    }
    return undefined;
}

const TOOL_ARG_FILE_PATH_FIELDS = ['path', 'file_path', 'filePath', 'filename', 'target_file', 'file'] as const;

function pickToolArgFilePath(args: Record<string, unknown>): string | undefined {
    for (const key of TOOL_ARG_FILE_PATH_FIELDS) {
        const value = args[key];
        if (typeof value === 'string' && value.trim()) {
            return value.trim();
        }
    }
    return undefined;
}

/** Best-effort file path from tool args JSON, including partial streaming payloads. */
export function extractToolArgFilePath(argsJson?: string): string | undefined {
    return argsJson ? toolArgFilePathMemo.get(argsJson) : undefined;
}

const toolArgFilePathMemo = new QaapTextMemo(findToolArgFilePath);

function findToolArgFilePath(argsJson: string): string | undefined {
    const trimmed = argsJson.trim();
    if (!trimmed || trimmed === '{}') {
        return undefined;
    }
    try {
        return pickToolArgFilePath(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
        const match = trimmed.match(
            /"(?:file_path|path|filePath|filename|target_file|file)"\s*:\s*"((?:[^"\\]|\\.)*)"/,
        ) ?? trimmed.match(
            /<(?:file_path|path|filePath|filename|target_file|file)>\s*([^<]+?)\s*<\/(?:file_path|path|filePath|filename|target_file|file)>/i,
        ) ?? trimmed.match(
            /<(?:file_path|path|filePath|filename|target_file|file)>\s*([^\n\r<]+)/i,
        );
        if (!match?.[1]) {
            return undefined;
        }
        const decoded = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
        return decoded || undefined;
    }
}

/** Basename + optional line range, e.g. `mobile-projects-panel.ts L2505-2554`. */
export function formatReadToolDetailFromArgs(argsJson?: string): string | undefined {
    if (!argsJson) {
        return undefined;
    }
    try {
        const args = JSON.parse(argsJson) as Record<string, unknown>;
        const filePath = pickToolArgFilePath(args);
        if (!filePath) {
            return undefined;
        }
        const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
        const fileName = parts.pop() ?? filePath;
        const range = formatReadToolLineRange(args);
        return range ? `${fileName} ${range}` : fileName;
    } catch {
        const filePath = extractToolArgFilePath(argsJson);
        if (!filePath) {
            return undefined;
        }
        const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
        return parts.pop() ?? filePath;
    }
}

/** What each tool of Qaap's own server for agents does, as the user reads it. */
const QAAQ_TOOL_LABELS: Readonly<Record<string, () => string>> = {
    qaaq_delegate: () => nls.localize('qaap/subagentTool/delegate', 'Starting a subagent'),
    qaaq_task_wait: () => nls.localize('qaap/subagentTool/wait', 'Waiting for subagents'),
    qaaq_task_status: () => nls.localize('qaap/subagentTool/status', 'Checking subagents'),
    qaaq_task_send: () => nls.localize('qaap/subagentTool/send', 'Writing to a subagent'),
    qaaq_task_cancel: () => nls.localize('qaap/subagentTool/cancel', 'Stopping a subagent'),
    qaaq_child_apply: () => nls.localize('qaap/subagentTool/apply', 'Bringing in the changes of a subagent'),
    qaaq_list_agents: () => nls.localize('qaap/subagentTool/listAgents', 'Checking which agents can help'),
};

/** An MCP tool without the marks of its transport: `mcp__notion__search_pages` is `notion: search pages`. `undefined` for any other tool. */
export function describeMcpTool(toolName: string): string | undefined {
    const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(toolName) ?? /^(qaaq_[0-9a-f]{16})_(.+)$/.exec(toolName) ?? [];
    if (!server) {
        return undefined;
    }
    const words = (text: string): string => text.replace(/[_-]+/g, ' ').trim();
    return /^qaaq(_[0-9a-f]{16})?$/.test(server) ? QAAQ_TOOL_LABELS[tool]?.() ?? words(tool.replace(/^qaaq_/, '')) : `${words(server)}: ${words(tool)}`;
}

export function formatToolActivityLabel(toolName: string | undefined | null, argsJson?: string): string {
    const safeToolName = toolName ?? '';
    const name = safeToolName.trim().toLowerCase();

    // Try to extract a meaningful detail (file name or command) from the tool args.
    let detail: string | undefined;
    if (argsJson) {
        try {
            const args = JSON.parse(argsJson) as Record<string, unknown>;
            const filePath = (typeof args.path === 'string' && args.path)
                ? args.path
                : (typeof args.file_path === 'string' && args.file_path)
                    ? args.file_path
                    : undefined;
            if (filePath) {
                const parts = filePath.split('/').filter(Boolean);
                // The folder of a task's own copy (`3655e20f`) says nothing.
                detail = parts.slice(-2).filter((part, index, shown) => index === shown.length - 1 || !/^[0-9a-f]{8}$/.test(part)).join('/');
            } else if (typeof args.command === 'string' && args.command.trim()) {
                const cmd = unwrapShellCommand(args.command.trim());
                detail = cmd.length > 40 ? `${cmd.slice(0, 37)}…` : cmd;
            } else if (typeof args.pattern === 'string' && args.pattern.trim()) {
                const pat = args.pattern.trim();
                detail = pat.length > 30 ? `${pat.slice(0, 27)}…` : pat;
            } else if (typeof args.query === 'string' && args.query.trim()) {
                const q = args.query.trim();
                detail = q.length > 30 ? `${q.slice(0, 27)}…` : q;
            }
        } catch { /* partial or non-JSON args — fall back to generic label */ }
    }

    const mcp = describeMcpTool(safeToolName.trim());
    if (mcp) {
        return mcp;
    }
    if (!name) {
        return detail ? `Working on ${detail}` : 'Working';
    }
    if (name.includes('grep') || name.includes('search') || name.includes('glob') || name.includes('web_search')) {
        return detail ? `Searching: ${detail}` : 'Searching';
    }
    if (isPureReadToolName(name)) {
        const readDetail = formatReadToolDetailFromArgs(argsJson);
        return readDetail ? `Read ${readDetail}` : 'Read';
    }
    if (name.includes('list') || name.includes('ls')) {
        return detail ? `Reading ${detail}` : 'Reading files';
    }
    if (name.includes('bash') || name.includes('shell') || name.includes('terminal') || name.includes('run_')) {
        if (detail && /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b|(?:vite|next|astro|remix)\s+(?:dev|start)?\b/i.test(detail)) {
            return `Started server: ${detail}`;
        }
        // A command mentioning a URL or preview only proves that the command was requested. It
        // says nothing about whether the port answered, the page rendered, or the app survived
        // hydration. Readiness is emitted by the preview probe/visual verifier, never inferred
        // from an agent's shell text.
        return detail ? `Ran command: ${detail}` : 'Ran command';
    }
    if (name.includes('write') || name.includes('edit') || name.includes('patch') || name.includes('replace')) {
        const created = name.includes('write') || name.includes('create');
        if (created) {
            return detail ? `Created file: ${detail}` : 'Created file';
        }
        return detail ? `Edited file: ${detail}` : 'Edited file';
    }
    if (name.includes('think')) {
        return 'Thinking';
    }
    return safeToolName.replace(/_/g, ' ');
}

function sliceLastTurnMessages(
    messages: QaapAgentConversationListMetricsInput['messages'],
): QaapAgentConversationListMetricsInput['messages'] {
    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
            lastUserIndex = i;
            break;
        }
    }
    return lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages;
}

function findLastUserMessage(
    messages: QaapAgentConversationListMetricsInput['messages'],
): QaapAgentConversationListMetricsInput['messages'][number] | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
            return messages[i];
        }
    }
    return undefined;
}

/**
 * Diff stats the agent reported in its latest message that has any. Earlier messages are not summed: each
 * one reports a snapshot (often a repeated `git diff --stat`), so adding them counts the same lines again.
 */
function aggregateDiffStats(
    messages: QaapAgentConversationListMetricsInput['messages'],
): Pick<QaapAgentConversationListMetrics, 'linesAdded' | 'linesRemoved'> {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role !== 'agent') {
            continue;
        }
        let added = 0;
        let removed = 0;
        for (const text of collectMessageTexts(message)) {
            const parsed = parseDiffStatsFromText(text);
            if (parsed) {
                added += parsed.added;
                removed += parsed.removed;
            }
        }
        if (added > 0 || removed > 0) {
            return { linesAdded: added, linesRemoved: removed };
        }
    }
    return {};
}

function collectMessageTexts(
    message: QaapAgentConversationListMetricsInput['messages'][number],
): string[] {
    const texts: string[] = [];
    const content = message.content?.trim() ?? '';
    if (content) {
        texts.push(content);
    }
    for (const segment of resolveMetricMessageSegments(message)) {
        if (segment.type === 'text' || segment.type === 'thinking') {
            const segmentText = segment.content?.trim() ?? '';
            if (segmentText) {
                texts.push(segmentText);
            }
        } else if (segment.result?.trim()) {
            texts.push(segment.result);
        } else if (segment.args?.trim()) {
            texts.push(segment.args);
        }
    }
    return texts;
}

export function conversationTurnProgressRatio(current: number, total: number): number {
    if (total <= 0) {
        return 0;
    }
    return Math.min(1, Math.max(0, current / total));
}

function resolveConversationTurnProgress(
    turnMessages: QaapAgentConversationListMetricsInput['messages'],
): Pick<QaapAgentConversationListMetrics, 'turnProgressCurrent' | 'turnProgressTotal'> | undefined {
    const tools: boolean[] = [];
    for (const message of turnMessages) {
        if (message.role !== 'agent') {
            continue;
        }
        for (const segment of resolveMetricMessageSegments(message)) {
            if (segment.type === 'tool') {
                tools.push(segment.finished);
            }
        }
    }
    if (tools.length > 0) {
        const finished = tools.filter(done => done).length;
        const hasActive = tools.some(done => !done);
        const total = tools.length;
        const current = Math.min(total, finished + (hasActive ? 1 : 0));
        return { turnProgressCurrent: current, turnProgressTotal: total };
    }
    const lastAgent = [...turnMessages].reverse().find(message => message.role === 'agent');
    if (!lastAgent) {
        return undefined;
    }
    const lastAgentSegments = resolveMetricMessageSegments(lastAgent);
    const hasThinking = lastAgentSegments.some(segment =>
        segment.type === 'thinking' && segment.content.trim().length > 0) ?? false;
    const hasText = lastAgentSegments.some(segment =>
        segment.type === 'text' && segment.content.trim().length > 0) ?? false;
    let current = 1;
    if (hasText) {
        current = 3;
    } else if (hasThinking) {
        current = 2;
    }
    return {
        turnProgressCurrent: current,
        turnProgressTotal: STREAMING_TURN_FALLBACK_TOTAL,
    };
}

function resolveStreamingActivityLabel(
    turnMessages: QaapAgentConversationListMetricsInput['messages'],
): string | undefined {
    const lastAgent = [...turnMessages].reverse().find(message => message.role === 'agent');
    if (!lastAgent) {
        return undefined;
    }
    const segments = resolveMetricMessageSegments(lastAgent);
    if (segments.length === 0) {
        return undefined;
    }
    const activeTool = [...segments]
        .reverse()
        .find((segment): segment is Extract<QaapAgentMessageSegment, { type: 'tool' }> =>
            segment.type === 'tool' && !segment.finished);
    if (activeTool) {
        return formatToolActivityLabel(activeTool.name, activeTool.args);
    }
    // Between two steps the last one says more than nothing: many harnesses report a step only once it is over.
    const last = segments[segments.length - 1];
    if (last.type === 'tool') {
        return formatToolActivityLabel(last.name, last.args);
    }
    const thinking = segments.some(segment =>
        segment.type === 'thinking' && segment.content.trim().length > 0);
    const hasText = segments.some(segment =>
        segment.type === 'text' && segment.content.trim().length > 0);
    if (thinking && !hasText) {
        return 'Thinking';
    }
    return undefined;
}

function resolveMetricMessageSegments(
    message: QaapAgentConversationListMetricsInput['messages'][number],
): ReadonlyArray<QaapAgentMessageSegment> {
    if (message.traceEvents?.length) {
        return traceEventsToSegments(message.traceEvents) as QaapAgentMessageSegment[];
    }
    return message.segments ?? [];
}

function resolveLastTurnDurationMs(
    messages: QaapAgentConversationListMetricsInput['messages'],
): number | undefined {
    let lastUser: QaapAgentConversationListMetricsInput['messages'][number] | undefined;
    let lastAgent: QaapAgentConversationListMetricsInput['messages'][number] | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!lastAgent && message.role === 'agent') {
            lastAgent = message;
        }
        if (!lastUser && message.role === 'user') {
            lastUser = message;
        }
        if (lastUser && lastAgent) {
            break;
        }
    }
    if (!lastUser || !lastAgent || lastAgent.createdAt < lastUser.createdAt) {
        return undefined;
    }
    // Its message is created with the first thing it says; the turn goes on until its run ends.
    return Math.max(0, (lastAgent.runFinishedAt ?? lastAgent.createdAt) - lastUser.createdAt);
}
