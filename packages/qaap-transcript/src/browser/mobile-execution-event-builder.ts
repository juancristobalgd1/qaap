// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// ─── Execution Event Builder (mobile) ────────────────────────────────────────
//
// Transforms a flat list of agent message segments (text / thinking / tool)
// into the event-based timeline tree: narrative events with grouped tool
// children. Extracted from qaap-execution-event-timeline.ts.

import { resolveTranscriptDelegationToolKind } from '../common/qaap-transcript-delegation-core';
import { formatQaapTranscriptDeviceToolDetail, parseQaapTranscriptDeviceToolOperation } from '../common/qaap-transcript-device-tool';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { describeMcpTool, extractToolArgFilePath, formatReadToolDetailFromArgs } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-list-metrics';
import { classifyTranscriptToolActivityKind, extractTranscriptTaskSummary } from '../common/qaap-agent-transcript-segments';
import { isTranscriptSubagentToolName } from '../common/qaap-transcript-activity-nesting';
import { parseQaapTranscriptPreviewToolOperation } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { unwrapShellCommand } from '@theia/qaap-shared-core/lib/common/qaap-shell-command';
import { isAgentToolResultFailure } from '@theia/qaap-shared-core/lib/common/qaap-transcript-content-display';
import { isTranscriptToolCallRejected } from '../common/qaap-transcript-tool-rejection';
import {
    isTranscriptWebSearchTool,
    parseTranscriptWebSearchQuery,
} from '../common/qaap-transcript-web-search-core';
import type {
    MobileEventKind,
    MobileExecutionTool,
    MobileExecutionEvent,
    MobileExecutionTimeline
} from './mobile-execution-event-types';

export function buildMobileExecutionEvents(segments: readonly QaapAgentMessageSegmentDTO[]): MobileExecutionTimeline {
    const events: MobileExecutionEvent[] = [];
    // Accumulate consecutive text/thinking segments so that none are silently
    // dropped. Each entry becomes part of the narrative for the next event
    // (or the closing narrative if no more tools follow).
    let pendingNarrative: string[] = [];
    let closingNarrative: string[] = [];

    for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];

        if (segment.type === 'text') {
            const text = segment.content?.trim();
            if (!text) {
                continue;
            }
            pendingNarrative.push(text);
            continue;
        }

        if (segment.type === 'thinking') {
            // Thinking segments can serve as narrative if no text is available.
            // Only use the first thinking segment as narrative; subsequent
            // thinking segments are appended so none are dropped.
            const text = segment.content?.trim();
            if (text) {
                const excerpt = text.length > 120 ? text.slice(0, 117) + '...' : text;
                pendingNarrative.push(excerpt);
            }
            continue;
        }

        // Tool segment
        const descriptor = describeMobileTool(segment);
        const lastEvent = events[events.length - 1];

        // Merge into last event if no new narrative and same kind: back-to-back commands
        // collapse into one "Run N commands" row. The event id stays keyed by the lead tool,
        // so appending a command patches the group in place; a streaming command whose kind
        // flips (run → verification) splits off and falls back to a rebuild once.
        if (lastEvent && pendingNarrative.length === 0 && lastEvent.kind === descriptor.kind) {
            lastEvent.tools.push(toMobileTool(segment, i, descriptor));
            updateMobileEventState(lastEvent);
            continue;
        }

        // Start new event
        let narrative: string;
        let narrativeSource: 'agent' | 'synthetic';
        if (pendingNarrative.length > 0) {
            narrative = pendingNarrative.join('\n\n');
            narrativeSource = 'agent';
            pendingNarrative = [];
        } else {
            narrative = descriptor.narrative;
            narrativeSource = 'synthetic';
        }

        // Stable id keyed by the lead toolUseId so remounts / open-state maps
        // survive stream growth. Positional `m-event-N` broke whenever narrative
        // inserted a new group ahead of existing ones.
        const event: MobileExecutionEvent = {
            id: `m-event-${segment.toolUseId}`,
            narrative,
            narrativeSource,
            kind: descriptor.kind,
            icon: descriptor.icon,
            verb: descriptor.verb,
            tools: [toMobileTool(segment, i, descriptor)],
            hasPending: !segment.finished,
            hasError: isToolError(segment),
            deniedCount: isToolRejected(segment) ? 1 : 0,
        };
        events.push(event);
    }

    if (pendingNarrative.length > 0) {
        closingNarrative = pendingNarrative;
    }

    return { events, closingNarrative: closingNarrative.length > 0 ? closingNarrative.join('\n\n') : undefined };
}

function toMobileTool(
    segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>,
    segmentIndex: number,
    descriptor: MobileToolDescriptor,
): MobileExecutionTool {
    return {
        segment,
        segmentIndex,
        kind: descriptor.kind,
        verb: descriptor.verb,
        detail: extractToolDetail(segment, descriptor.kind),
        filePath: resolveToolFilePath(segment),
        isTerminal: descriptor.kind === 'run' || descriptor.kind === 'verification',
        isVerification: descriptor.kind === 'verification',
        isError: isToolError(segment),
        isRejected: isToolRejected(segment),
        isFinished: segment.finished,
    };
}

function updateMobileEventState(event: MobileExecutionEvent): void {
    event.hasPending = event.tools.some(t => !t.isFinished);
    event.hasError = event.tools.some(t => t.isError);
    event.deniedCount = event.tools.filter(t => t.isRejected).length;
}

/** A finished call the user (or the Tool Gate) refused: it never ran, so it is neither an error nor a completed step. */
function isToolRejected(segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>): boolean {
    return segment.finished && isTranscriptToolCallRejected(segment.result);
}

function isToolError(segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>): boolean {
    if (!segment.finished || isToolRejected(segment)) {
        return false;
    }
    // Use the shared failure detector so substrings inside file paths
    // (e.g. css-syntax-error.js) and Read payloads don't trigger false positives.
    return isAgentToolResultFailure(segment.result, { toolName: segment.name });
}

// ─── Tool classification ─────────────────────────────────────────────────────

interface MobileToolDescriptor {
    kind: MobileEventKind;
    icon: string;
    verb: string;
    narrative: string;
}

function describeMobileTool(segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>): MobileToolDescriptor {
    const name = segment.name.toLowerCase();
    const activityKind = classifyTranscriptToolActivityKind(segment.name);

    const deviceOp = parseQaapTranscriptDeviceToolOperation(segment.name);
    if (deviceOp) {
        return {
            // device_run, device_flow and device_find print agent-device's output: the terminal card shows it; the rest are plain rows.
            kind: deviceOp === 'run' || deviceOp === 'flow' || deviceOp === 'find' ? 'run' : 'other',
            icon: 'codicon-device-mobile',
            verb: nls.localize('qaap/transcript/deviceToolVerb', 'Device'),
            narrative: nls.localize('qaap/transcript/deviceToolNarrative', "I'm using a simulator or emulator."),
        };
    }
    const previewOp = parseQaapTranscriptPreviewToolOperation(segment.name);
    if (previewOp) {
        return {
            kind: 'other',
            icon: 'codicon-browser',
            verb: nls.localize('qaap/transcript/previewToolVerb', 'Preview'),
            narrative: nls.localize('qaap/transcript/previewToolNarrative', 'Running the app preview.'),
        };
    }
    if (resolveTranscriptDelegationToolKind(segment.name) || /^(?:mcp__)?qaaq(?:_[0-9a-f]{16})?_+qaaq_list_agents$/.test(segment.name)) {
        return {
            kind: 'other',
            icon: 'codicon-organization',
            verb: nls.localize('qaap/transcript/teamToolVerb', 'Team'),
            narrative: nls.localize('qaap/transcript/teamToolNarrative', "I'm working with other agents."),
        };
    }
    if (isTranscriptWebSearchTool(segment.name)) {
        return {
            kind: 'explore',
            icon: 'codicon-globe',
            verb: segment.finished ? 'Searched' : 'Searching',
            narrative: "I'm searching the web.",
        };
    }
    if (activityKind === 'terminal' || matchesName(name, [
        'bash', 'shell', 'terminal', 'command', 'exec', 'run', 'npm', 'yarn', 'pnpm', 'node',
        'vitest', 'test', 'lint', 'typecheck', 'tsc',
    ])) {
        return {
            kind: 'run',
            icon: 'codicon-terminal',
            verb: nls.localize('qaap/transcript/agentCommandVerb', 'Run'),
            narrative: nls.localize('qaap/transcript/agentCommandNarrative', "I'm running commands."),
        };
    }
    if (activityKind === 'searching' || matchesName(name, ['grep', 'glob', 'search', 'find', 'ripgrep', 'rg'])) {
        return { kind: 'explore', icon: 'codicon-search', verb: 'Explore', narrative: "I'm looking through the project structure." };
    }
    if (activityKind === 'reading' || matchesName(name, ['read', 'open', 'fetch', 'list', 'ls'])) {
        return { kind: 'read', icon: 'codicon-file', verb: 'Read', narrative: "I'm checking the relevant files." };
    }
    if (matchesName(name, ['write', 'create', 'new'])) {
        return { kind: 'write', icon: 'codicon-new-file', verb: 'Write', narrative: "I'm writing the implementation." };
    }
    if (activityKind === 'editing' || matchesName(name, ['edit', 'update', 'patch', 'replace', 'modify', 'multi'])) {
        return { kind: 'edit', icon: 'codicon-edit', verb: 'Update', narrative: "I'm updating the implementation." };
    }
    if (matchesName(name, ['delete', 'remove', 'rm'])) {
        return { kind: 'delete', icon: 'codicon-trash', verb: 'Delete', narrative: "I'm removing obsolete pieces." };
    }
    if (isTranscriptSubagentToolName(segment.name)) {
        const verb = segment.name.trim().toLowerCase() === 'agent' ? 'Agent' : 'Task';
        return {
            kind: 'other',
            icon: 'codicon-robot',
            verb,
            narrative: "I'm launching a subagent.",
        };
    }
    return { kind: 'other', icon: 'codicon-tools', verb: 'Use', narrative: "I'm applying the next step." };
}

function matchesName(name: string, tokens: string[]): boolean {
    const normalized = name.split(/[^a-z0-9]+|_/).filter(Boolean);
    return tokens.some(token => normalized.includes(token));
}

function extractToolDetail(segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>, kind: MobileEventKind): string {
    const deviceOp = parseQaapTranscriptDeviceToolOperation(segment.name);
    if (deviceOp) {
        return formatQaapTranscriptDeviceToolDetail(deviceOp, segment.args);
    }
    const previewOp = parseQaapTranscriptPreviewToolOperation(segment.name);
    if (previewOp) {
        return `preview_${previewOp}`;
    }
    if (isTranscriptWebSearchTool(segment.name)) {
        return parseTranscriptWebSearchQuery(segment.args) || segment.name;
    }
    if (kind === 'run' || kind === 'verification') {
        return extractCommand(segment.args) ?? segment.name;
    }
    if (kind === 'read' || kind === 'write' || kind === 'edit' || kind === 'delete') {
        // Prefer basename + optional line range (`auth.ts L10-40`) over the bare tool name.
        const readDetail = formatReadToolDetailFromArgs(segment.args);
        if (readDetail) {
            return readDetail;
        }
        const filePath = resolveToolFilePath(segment);
        if (filePath) {
            return fileBasename(filePath);
        }
        // Never fall back to "Read" — that looks like a missing filename in the group rows.
        return 'file';
    }
    if (kind === 'explore') {
        const exploreDetail = extractExploreDetail(segment.args);
        if (exploreDetail) {
            return exploreDetail;
        }
        const filePath = resolveToolFilePath(segment);
        if (filePath) {
            return fileBasename(filePath);
        }
        return 'workspace';
    }
    if (isTranscriptSubagentToolName(segment.name)) {
        return extractTranscriptTaskSummary(segment.args ?? '') ?? 'task';
    }
    const filePath = resolveToolFilePath(segment);
    if (filePath) {
        return fileBasename(filePath);
    }
    return describeMcpTool(segment.name) ?? segment.name;
}

function extractCommand(args: string | undefined): string | undefined {
    if (!args) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(args);
        if (typeof parsed === 'object' && parsed !== null) {
            const command = parsed.command ?? parsed.cmd ?? parsed.input;
            if (typeof command === 'string') {
                return unwrapShellCommand(command.trim());
            }
        }
    } catch {
        return args;
    }
    return undefined;
}

/** Path from tool args, with `<path>` recovery from the result when args were wiped. */
function resolveToolFilePath(segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>): string | undefined {
    return extractToolArgFilePath(segment.args) ?? extractToolArgFilePath(segment.result);
}

function fileBasename(filePath: string): string {
    const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.pop() ?? filePath;
}

/** Glob tokens that are not useful as a standalone Explore row label. */
const TRIVIAL_EXPLORE_PATTERNS = new Set(['*', '**', '**/*', '**/**', '.']);

function isMeaningfulExplorePattern(value: string): boolean {
    const trimmed = value.trim();
    return trimmed.length > 0 && !TRIVIAL_EXPLORE_PATTERNS.has(trimmed);
}

/** Pattern / directory for Glob·Grep rows so the group does not just repeat the tool name. */
function extractExploreDetail(args: string | undefined): string | undefined {
    if (!args?.trim()) {
        return undefined;
    }
    const truncate = (value: string): string => (value.length > 48 ? `${value.slice(0, 45)}…` : value);
    try {
        const parsed = JSON.parse(args) as Record<string, unknown>;
        let pattern: string | undefined;
        for (const key of ['pattern', 'glob_pattern', 'glob', 'query'] as const) {
            const value = parsed[key];
            if (typeof value === 'string' && isMeaningfulExplorePattern(value)) {
                pattern = value.trim();
                break;
            }
        }
        let location: string | undefined;
        for (const key of ['path', 'target_directory', 'target_file'] as const) {
            const value = parsed[key];
            if (typeof value === 'string' && value.trim()) {
                location = value.trim();
                break;
            }
        }
        if (pattern && location) {
            const shortLocation = fileBasename(location);
            const combined = `${pattern} in ${shortLocation}`;
            return truncate(combined.length <= 48 ? combined : pattern);
        }
        if (pattern) {
            return truncate(pattern);
        }
        if (location) {
            return truncate(location);
        }
    } catch {
        const match = args.match(/"(?:pattern|glob_pattern|glob|query)"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (match?.[1]) {
            const decoded = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
            if (isMeaningfulExplorePattern(decoded)) {
                return truncate(decoded);
            }
        }
        const pathMatch = args.match(/"(?:path|target_directory|target_file)"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (pathMatch?.[1]) {
            const decoded = pathMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
            if (decoded) {
                return truncate(decoded);
            }
        }
    }
    return undefined;
}
