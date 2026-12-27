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
import { sanitizeQaapTraceEchoes, traceEventsToSegments, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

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

type MetricsMessage = QaapAgentConversationListMetricsInput['messages'][number];

/**
 * Remembers what `scan` found in the text of an object, and scans again only when that object's text differs. A
 * streaming turn re-reads every message on each event, and messages are also filled in place: comparing the string
 * notices that, and costs nothing when it is the same one.
 */
function memoTextScan<T>(scan: (text: string) => T): (owner: object, text: string) => T {
    const cache = new WeakMap<object, { readonly text: string; readonly value: T }>();
    return (owner, text) => {
        const cached = cache.get(owner);
        if (cached && cached.text === text) {
            return cached.value;
        }
        const value = scan(text);
        cache.set(owner, { text, value });
        return value;
    };
}

const scanTextForGit = memoTextScan(textInvokesGit);
const scanTextForDiffStats = memoTextScan(text => parseDiffStatsFromText(text));
const scanToolArgsForGitKind = memoTextScan(text => sidebarGitActionKindFromText(text));

interface ResolvedMetricsMessage {
    readonly segments: MetricsSegmentIndex;
    /** What the scan of the message's own text is remembered under. */
    readonly contentOwner: object;
}

type MetricsSegmentResolver = (message: MetricsMessage) => ResolvedMetricsMessage;

export function conversationMessagesHaveGitOperation(
    messages: QaapAgentConversationListMetricsInput['messages'],
    segmentsOf: MetricsSegmentResolver = message => resolveMetricMessage(message),
): boolean {
    for (const message of messages) {
        const { segments, contentOwner } = segmentsOf(message);
        const content = message.content?.trim();
        if ((content && scanTextForGit(contentOwner, content)) || segments.invokesGit()) {
            return true;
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
    segmentsOf: MetricsSegmentResolver = message => resolveMetricMessage(message),
): QaapSidebarGitActionKind | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        const fromTool = segmentsOf(message).segments.lastGitActionKind();
        if (fromTool) {
            return fromTool;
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
    // Each message is turned into segments once per computation, however many metrics read it.
    const previous = new Map(input.messages.map((message, index) => [message, input.messages[index - 1]]));
    const resolved = new Map<MetricsMessage, ResolvedMetricsMessage>();
    const claimed = new Set<TraceMessageCache>();
    const segmentsOf: MetricsSegmentResolver = message => {
        let entry = resolved.get(message);
        if (!entry) {
            entry = resolveMetricMessage(message, previous.get(message), claimed);
            resolved.set(message, entry);
        }
        return entry;
    };
    const turnMessages = sliceLastTurnMessages(input.messages);
    const diff = aggregateDiffStats(input.messages, segmentsOf);
    const lastGitActionKind = resolveLastSidebarGitActionKind(input.messages, segmentsOf);
    const hasGitOperation = !!lastGitActionKind || conversationMessagesHaveGitOperation(input.messages, segmentsOf)
        ? true
        : undefined;
    if (input.status === 'streaming') {
        const turnProgress = resolveConversationTurnProgress(turnMessages, segmentsOf);
        return {
            ...diff,
            hasGitOperation,
            ...(lastGitActionKind ? { lastGitActionKind } : {}),
            turnStartedAt: findLastUserMessage(input.messages)?.createdAt,
            activityLabel: resolveStreamingActivityLabel(turnMessages, segmentsOf),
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
    segmentsOf: MetricsSegmentResolver,
): Pick<QaapAgentConversationListMetrics, 'linesAdded' | 'linesRemoved'> {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role !== 'agent') {
            continue;
        }
        const { segments, contentOwner } = segmentsOf(message);
        const content = message.content?.trim();
        const ofContent = content ? scanTextForDiffStats(contentOwner, content) : undefined;
        const ofSegments = segments.diffStats();
        const added = ofSegments.added + (ofContent?.added ?? 0);
        const removed = ofSegments.removed + (ofContent?.removed ?? 0);
        if (added > 0 || removed > 0) {
            return { linesAdded: added, linesRemoved: removed };
        }
    }
    return {};
}

/** The text of a segment the metrics scan: a tool's result, or its arguments while it has none. */
function metricsTextOf(segment: QaapAgentMessageSegment): string | undefined {
    if (segment.type === 'text' || segment.type === 'thinking') {
        return segment.content?.trim() || undefined;
    }
    if (segment.result?.trim()) {
        return segment.result;
    }
    return segment.args?.trim() ? segment.args : undefined;
}

export function conversationTurnProgressRatio(current: number, total: number): number {
    if (total <= 0) {
        return 0;
    }
    return Math.min(1, Math.max(0, current / total));
}

function resolveConversationTurnProgress(
    turnMessages: QaapAgentConversationListMetricsInput['messages'],
    segmentsOf: MetricsSegmentResolver,
): Pick<QaapAgentConversationListMetrics, 'turnProgressCurrent' | 'turnProgressTotal'> | undefined {
    let total = 0;
    let finished = 0;
    for (const message of turnMessages) {
        if (message.role === 'agent') {
            const { segments } = segmentsOf(message);
            total += segments.toolCount;
            finished += segments.finishedToolCount;
        }
    }
    if (total > 0) {
        const current = Math.min(total, finished + (finished < total ? 1 : 0));
        return { turnProgressCurrent: current, turnProgressTotal: total };
    }
    const lastAgent = [...turnMessages].reverse().find(message => message.role === 'agent');
    if (!lastAgent) {
        return undefined;
    }
    const { hasThinking, hasText } = segmentsOf(lastAgent).segments;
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
    segmentsOf: MetricsSegmentResolver,
): string | undefined {
    const lastAgent = [...turnMessages].reverse().find(message => message.role === 'agent');
    if (!lastAgent) {
        return undefined;
    }
    const { segments } = segmentsOf(lastAgent);
    const last = segments.last();
    if (!last) {
        return undefined;
    }
    const activeTool = segments.lastActiveTool();
    if (activeTool) {
        return toolSegmentActivityLabel(activeTool);
    }
    // Between two steps the last one says more than nothing: many harnesses report a step only once it is over.
    if (last.type === 'tool') {
        return toolSegmentActivityLabel(last);
    }
    if (segments.hasThinking && !segments.hasText) {
        return 'Thinking';
    }
    return undefined;
}

type MetricsToolSegment = Extract<QaapAgentMessageSegment, { type: 'tool' }>;

/** The label parses the tool's arguments, which can be a whole file; the tool stays the last one for many events. */
const toolActivityLabels = new WeakMap<MetricsToolSegment, { readonly name: string; readonly args: string; readonly label: string }>();

function toolSegmentActivityLabel(segment: MetricsToolSegment): string {
    const cached = toolActivityLabels.get(segment);
    if (cached && cached.name === segment.name && cached.args === segment.args) {
        return cached.label;
    }
    const label = formatToolActivityLabel(segment.name, segment.args);
    toolActivityLabels.set(segment, { name: segment.name, args: segment.args, label });
    return label;
}

/** One trace event or stored segment, with what the metrics already read from it. */
interface MetricsSegmentEntry {
    /** The event's fields the metrics can see, as they were when the entry was made; unset for a stored segment. */
    readonly type?: QaapTranscriptTraceEventDTO['type'];
    readonly id?: string;
    readonly status?: string;
    readonly name?: string;
    readonly args?: string;
    readonly result?: string;
    /** The text of an event that is not a tool. */
    readonly text?: string;
    /** Unset when the event shows nothing (an empty text, a checkpoint, the closing report). */
    readonly segment: QaapAgentMessageSegment | undefined;
    /** `false` once another entry took its place: whatever still waits to be scanned no longer counts. */
    current: boolean;
    /** Set once scanned and added to the totals. */
    diff?: { readonly added: number; readonly removed: number };
    git?: boolean;
}

const NO_DIFF_STATS = { added: 0, removed: 0 } as const;

/** Replaced entries a scan queue may hold on top of twice the trace, so that short traces are not filtered all the time. */
const PENDING_SLACK = 64;

/**
 * The segments of one message together with the totals the metrics need. A long turn holds thousands of trace events and
 * asks for the metrics on each new one: {@link update} replaces only what reads differently and the totals follow, so
 * nothing but the comparison looks at the whole trace. Texts are scanned only when a metric asks for them.
 */
export class MetricsSegmentIndex {
    protected readonly entries: MetricsSegmentEntry[] = [];
    protected segmentCount = 0;
    protected thinkingCount = 0;
    protected textCount = 0;
    protected tools = 0;
    protected finishedTools = 0;
    protected added = 0;
    protected removed = 0;
    protected gitCount = 0;
    protected diffPending: MetricsSegmentEntry[] = [];
    protected gitPending: MetricsSegmentEntry[] = [];

    static ofSegments(segments: ReadonlyArray<QaapAgentMessageSegment>): MetricsSegmentIndex {
        const index = new MetricsSegmentIndex();
        for (let i = 0; i < segments.length; i++) {
            index.replace(i, { segment: segments[i], current: true });
        }
        return index;
    }

    get toolCount(): number {
        return this.tools;
    }

    get finishedToolCount(): number {
        return this.finishedTools;
    }

    get hasThinking(): boolean {
        return this.thinkingCount > 0;
    }

    get hasText(): boolean {
        return this.textCount > 0;
    }

    update(events: ReadonlyArray<QaapTranscriptTraceEventDTO>): void {
        for (let i = 0; i < events.length; i++) {
            const entry = this.entries[i];
            if (!entry || !readsTheSame(entry, events[i])) {
                this.replace(i, toMetricsEntry(events[i]));
            }
        }
        // A trace that got shorter (removed, retried or replaced turn) lets go of the rest.
        while (this.entries.length > events.length) {
            this.drop(this.entries.pop()!);
        }
    }

    last(): QaapAgentMessageSegment | undefined {
        return this.segmentCount > 0 ? this.findLast(() => true) : undefined;
    }

    lastActiveTool(): MetricsToolSegment | undefined {
        return this.finishedTools < this.tools
            ? this.findLast(segment => segment.type === 'tool' && !segment.finished) as MetricsToolSegment | undefined
            : undefined;
    }

    lastGitActionKind(): QaapSidebarGitActionKind | undefined {
        if (this.tools > 0) {
            for (let i = this.entries.length - 1; i >= 0; i--) {
                const { segment } = this.entries[i];
                const kind = segment?.type === 'tool' ? scanToolArgsForGitKind(segment, segment.args ?? '') : undefined;
                if (kind) {
                    return kind;
                }
            }
        }
        return undefined;
    }

    /** The diff stats of all segments, summed. */
    diffStats(): { readonly added: number; readonly removed: number } {
        for (const entry of this.diffPending) {
            if (entry.current) {
                const text = metricsTextOf(entry.segment!);
                entry.diff = (text && scanTextForDiffStats(entry.segment!, text)) || NO_DIFF_STATS;
                this.added += entry.diff.added;
                this.removed += entry.diff.removed;
            }
        }
        this.diffPending = [];
        return { added: this.added, removed: this.removed };
    }

    invokesGit(): boolean {
        for (const entry of this.gitPending) {
            if (entry.current) {
                const text = metricsTextOf(entry.segment!);
                entry.git = !!text && scanTextForGit(entry.segment!, text);
                this.gitCount += entry.git ? 1 : 0;
            }
        }
        this.gitPending = [];
        return this.gitCount > 0;
    }

    protected findLast(matches: (segment: QaapAgentMessageSegment) => boolean): QaapAgentMessageSegment | undefined {
        for (let i = this.entries.length - 1; i >= 0; i--) {
            const { segment } = this.entries[i];
            if (segment && matches(segment)) {
                return segment;
            }
        }
        return undefined;
    }

    protected replace(index: number, entry: MetricsSegmentEntry): void {
        const replaced = this.entries[index];
        if (replaced) {
            this.drop(replaced);
        }
        this.entries[index] = entry;
        if (entry.segment) {
            this.count(entry.segment, 1);
            this.diffPending = this.withPending(this.diffPending, entry);
            this.gitPending = this.withPending(this.gitPending, entry);
        }
    }

    /**
     * Queues `entry` for a scan. A metric that is answered without a scan never empties its queue, so entries that were
     * replaced meanwhile (every earlier version of a growing text) are let go once they outnumber the trace.
     */
    protected withPending(pending: MetricsSegmentEntry[], entry: MetricsSegmentEntry): MetricsSegmentEntry[] {
        const kept = pending.length > 2 * this.entries.length + PENDING_SLACK ? pending.filter(({ current }) => current) : pending;
        kept.push(entry);
        return kept;
    }

    protected drop(entry: MetricsSegmentEntry): void {
        entry.current = false;
        if (entry.segment) {
            this.count(entry.segment, -1);
        }
        this.added -= entry.diff?.added ?? 0;
        this.removed -= entry.diff?.removed ?? 0;
        this.gitCount -= entry.git ? 1 : 0;
    }

    protected count(segment: QaapAgentMessageSegment, by: 1 | -1): void {
        this.segmentCount += by;
        if (segment.type === 'tool') {
            this.tools += by;
            this.finishedTools += segment.finished ? by : 0;
        } else if (segment.content.trim()) {
            if (segment.type === 'thinking') {
                this.thinkingCount += by;
            } else {
                this.textCount += by;
            }
        }
    }
}

/**
 * Whether an event still reads as it did when its entry was made: events are also filled in place, so being the same
 * object is not enough. This is the only place that decides an entry is out of date: a field the metrics read (see
 * `traceEventsToSegments`) must be compared here.
 */
function readsTheSame(entry: MetricsSegmentEntry, event: QaapTranscriptTraceEventDTO): boolean {
    if (entry.type !== event.type) {
        return false;
    }
    switch (event.type) {
        case 'tool_call':
            return entry.status === event.status && entry.args === event.args && entry.result === event.result
                && entry.name === event.name && entry.id === event.id;
        case 'thought':
        case 'assistant_text':
            return entry.text === event.content;
        case 'error':
        case 'run_cancelled':
            return entry.text === event.message && entry.id === event.id;
        default:
            return true;
    }
}

function toMetricsEntry(event: QaapTranscriptTraceEventDTO): MetricsSegmentEntry {
    const { type, id, status, name, args, result, content, message } = event as unknown as { readonly [field: string]: string | undefined };
    // One event makes at most one segment.
    const [segment] = traceEventsToSegments([event]) as QaapAgentMessageSegment[];
    return { type: type as QaapTranscriptTraceEventDTO['type'], id, status, name, args, result, text: content ?? message, segment, current: true };
}

/** What was already made of one message's trace. */
interface TraceMessageCache {
    /** One entry per event, at the position the event has in the trace: never more than the trace is long. */
    readonly segments: MetricsSegmentIndex;
    readonly contentOwner: object;
}

/**
 * Kept under the message before the one it describes: while a turn streams, the live message is a new object on every
 * event, and for some agents so are all of its trace events. The one before it stays the same.
 */
const traceMessageCaches = new WeakMap<MetricsMessage, TraceMessageCache>();
/** A conversation's first message has none before it, and must not share the cache of the second one. */
const firstTraceMessageCaches = new WeakMap<MetricsMessage, TraceMessageCache>();

/**
 * @param claimed the caches this computation already uses. An index changes when it is updated, so two messages that
 * would share one (the same object stands before both) must not.
 */
function resolveMetricMessage(message: MetricsMessage, previous?: MetricsMessage, claimed?: Set<TraceMessageCache>): ResolvedMetricsMessage {
    if (!message.traceEvents?.length) {
        return { segments: MetricsSegmentIndex.ofSegments(message.segments ?? []), contentOwner: message };
    }
    const caches = previous ? traceMessageCaches : firstTraceMessageCaches;
    let cache = caches.get(previous ?? message);
    if (!cache || claimed?.has(cache)) {
        cache = { segments: new MetricsSegmentIndex(), contentOwner: {} };
        caches.set(previous ?? message, cache);
    }
    claimed?.add(cache);
    // The echo filter needs the whole list; turning one event into segments does not.
    cache.segments.update(sanitizeQaapTraceEchoes(message.traceEvents));
    return cache;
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
