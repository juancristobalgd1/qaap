// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    estimateToolArgFileDiffStats,
    extractToolArgFilePath,
    formatToolActivityLabel,
    parseDiffStatsFromText,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-list-metrics';
import { resolveTranscriptActivityNavigationItems, type TranscriptActivityNavigationItem } from '../common/qaap-transcript-activity-navigation';
import { shouldOpenTranscriptToolDetails as shouldOpenTranscriptToolDetailsSegment, extractTranscriptDiffCard } from '../common/qaap-agent-transcript-segments';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isAgentToolResultFailure } from '@theia/qaap-shared-core/lib/common/qaap-transcript-content-display';
import type { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import type { MobileProjectsTranscriptMessagesHost } from './mobile-projects-transcript-messages-ui';
import { isTranscriptWebSearchTool } from '../common/qaap-transcript-web-search-core';
import { isTranscriptToolCallRejected, isTranscriptWriteToolFailed } from '../common/qaap-transcript-tool-rejection';

export class MobileProjectsTranscriptMessagesResolversUi {
    constructor(
        protected readonly host: MobileProjectsTranscriptMessagesHost,
        protected readonly contentUi: MobileProjectsTranscriptMessagesContentUi,
    ) { }

    resolveTranscriptActivityItems(
        segments: QaapAgentMessageSegmentDTO[],
        includeThinkingSteps = true,
        options?: import('../common/qaap-transcript-activity-navigation').TranscriptActivityNavigationOptions & {
            readonly messageId?: string;
            readonly resolveStepDurationMs?: (
                segmentIndex: number,
                segment: QaapAgentMessageSegmentDTO,
            ) => number | undefined;
            readonly resolveStepTimestamp?: (
                segmentIndex: number,
                segment: QaapAgentMessageSegmentDTO,
            ) => number | undefined;
        },
    ): TranscriptActivityNavigationItem[] {
        return resolveTranscriptActivityNavigationItems(segments, {
            localizeActivityLabel: label => this.host.projectRowsUi.localizeActivityLabel(label),
            formatToolActivityLabel,
            localizePlanningLabel: () => nls.localize('qaap/mobileProjects/transcriptActivityPlanningMoves', 'Planning next moves'),
            localizeWritingLabel: () => nls.localize('qaap/mobileProjects/transcriptActivityResponseReady', 'Preparing the response'),
            localizeFailedLabel: detail => nls.localize(
                'qaap/mobileProjects/transcriptActivityFailed',
                'Failed: {0}',
                detail,
            ),
            extractToolPath: args => this.extractTranscriptToolPath(args),
            extractToolCommand: args => this.extractTranscriptToolCommand(args),
            resolveToolKind: name => this.resolveTranscriptToolKind(name),
            isToolResultFailed: (result, toolName) => this.transcriptToolResultFailed(result, toolName),
            resolveStepDurationMs: options?.resolveStepDurationMs,
            resolveStepTimestamp: options?.resolveStepTimestamp,
        }, includeThinkingSteps, options);
    }

    resolveTranscriptChangedFiles(
        segments: QaapAgentMessageSegmentDTO[],
    ): Array<{
        readonly path: string;
        /** The path exactly as the tool reported it (usually absolute); `path` is shortened for display. */
        readonly fullPath?: string;
        readonly kind: 'edited' | 'created';
        readonly added?: number;
        readonly removed?: number;
    }> {
        const byPath = new Map<string, 'edited' | 'created'>();
        const fullPaths = new Map<string, string>();
        for (const segment of segments) {
            if (segment.type !== 'tool') {
                continue;
            }
            const kind = this.resolveTranscriptFileChangeKind(segment.name);
            if (!kind) {
                continue;
            }
            // A write the user (or the Tool Gate) refused, or one that failed, changed nothing: never count it.
            if (this.transcriptToolCallDidNotChangeFile(segment)) {
                continue;
            }
            for (const file of this.extractTranscriptToolFileChanges(segment.args)) {
                const path = this.compactTranscriptPath(file.path);
                const created = kind === 'created' || file.kind === 'add';
                byPath.set(path, created ? 'created' : byPath.get(path) ?? 'edited');
                fullPaths.set(path, file.path);
            }
        }
        return [...byPath.entries()].map(([path, kind]) => {
            const stats = this.resolveTranscriptFileDiffStats(segments, path);
            return {
                path,
                fullPath: fullPaths.get(path),
                kind,
                added: stats.added,
                removed: stats.removed,
            };
        });
    }

    resolveTranscriptDiffStats(
        segments: QaapAgentMessageSegmentDTO[],
    ): { readonly added: number; readonly removed: number } | undefined {
        let added = 0;
        let removed = 0;
        let found = false;
        for (const segment of segments) {
            const texts = segment.type === 'tool'
                ? [segment.args, segment.result ?? '']
                : [segment.content];
            for (const text of texts) {
                const parsed = parseDiffStatsFromText(this.contentUi.cleanTranscriptDisplayText(text));
                if (parsed) {
                    added += parsed.added;
                    removed += parsed.removed;
                    found = true;
                }
            }
        }
        return found ? { added, removed } : undefined;
    }

    resolveTranscriptFileDiffStats(
        segments: readonly QaapAgentMessageSegmentDTO[],
        filePath: string,
    ): { readonly added?: number; readonly removed?: number } {
        let added = 0;
        let removed = 0;
        let found = false;
        for (const segment of segments) {
            if (segment.type !== 'tool') {
                continue;
            }
            const path = this.extractTranscriptToolPath(segment.args);
            if (path !== filePath || this.transcriptToolCallDidNotChangeFile(segment)) {
                continue;
            }
            let segmentStats: { readonly added?: number; readonly removed?: number } | undefined;
            if (segment.result?.trim()) {
                const cleanResult = this.contentUi.cleanTranscriptDisplayText(segment.result);
                const card = extractTranscriptDiffCard(cleanResult);
                if (card) {
                    segmentStats = { added: card.added, removed: card.removed };
                } else {
                    segmentStats = parseDiffStatsFromText(cleanResult);
                }
            }
            if (!segmentStats) {
                segmentStats = estimateToolArgFileDiffStats(segment.args);
            }
            if (!segmentStats) {
                const cleanArgs = this.contentUi.cleanTranscriptDisplayText(segment.args);
                const card = extractTranscriptDiffCard(cleanArgs);
                if (card) {
                    segmentStats = { added: card.added, removed: card.removed };
                } else {
                    segmentStats = parseDiffStatsFromText(cleanArgs);
                }
            }
            if (!segmentStats && this.resolveTranscriptFileChangeKind(segment.name) === 'created') {
                segmentStats = { added: 1, removed: 0 };
            }
            if (segmentStats && ((segmentStats.added ?? 0) > 0 || (segmentStats.removed ?? 0) > 0)) {
                added += segmentStats.added ?? 0;
                removed += segmentStats.removed ?? 0;
                found = true;
            }
        }
        return found ? { added, removed } : {};
    }

    resolveTranscriptFileChangeKind(toolName: string): 'edited' | 'created' | undefined {
        const name = toolName.toLowerCase();
        if (name.includes('write') || name.includes('create')) {
            return 'created';
        }
        if (name.includes('edit') || name.includes('patch') || name.includes('replace') || name.includes('update') || name.includes('modify') || name.includes('apply')) {
            return 'edited';
        }
        return undefined;
    }

    /**
     * The files one edit call changed: its single `path` (every harness's Edit / Write), or each entry of `changes`
     * (a Codex patch that touched several files; `kind` is `add` | `delete` | `update`).
     */
    extractTranscriptToolFileChanges(argsJson: string): Array<{ readonly path: string; readonly kind?: string }> {
        try {
            const args = JSON.parse(argsJson) as { changes?: unknown };
            if (Array.isArray(args.changes)) {
                return args.changes
                    .filter((change): change is { path: string; kind?: unknown } =>
                        !!change && typeof change === 'object' && typeof (change as { path?: unknown }).path === 'string'
                        && !!(change as { path: string }).path.trim())
                    .map(change => ({ path: change.path, kind: typeof change.kind === 'string' ? change.kind : undefined }));
            }
        } catch {
            // Not JSON: the single-path extraction below handles XML-ish args.
        }
        const path = this.extractTranscriptToolRawPath(argsJson);
        if (!path) {
            return [];
        }
        let kind: string | undefined;
        try {
            const parsed = JSON.parse(argsJson) as { kind?: unknown };
            kind = typeof parsed.kind === 'string' ? parsed.kind : undefined;
        } catch {
            kind = undefined;
        }
        return [{ path, kind }];
    }

    extractTranscriptToolPath(argsJson: string): string | undefined {
        const path = this.extractTranscriptToolRawPath(argsJson);
        return path ? this.compactTranscriptPath(path) : undefined;
    }

    /** The file path a tool call targets, as reported (not shortened). */
    extractTranscriptToolRawPath(argsJson: string): string | undefined {
        try {
            const args = JSON.parse(argsJson) as Record<string, unknown>;
            const path = typeof args.path === 'string'
                ? args.path
                : typeof args.file_path === 'string'
                    ? args.file_path
                    : typeof args.filename === 'string'
                        ? args.filename
                        : typeof args.target_file === 'string'
                            ? args.target_file
                            : typeof args.file === 'string'
                                ? args.file
                                : undefined;
            return path?.trim() ? path : undefined;
        } catch {
            const path = extractToolArgFilePath(argsJson);
            return path?.trim() ? path : undefined;
        }
    }

    extractTranscriptToolCommand(argsJson: string): string | undefined {
        try {
            const args = JSON.parse(argsJson) as Record<string, unknown>;
            const command = [args.command, args.cmd, args.script]
                .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
            return command?.trim();
        } catch {
            const match = argsJson.match(/<(?:command|cmd|script)>\s*([\s\S]+?)\s*<\/(?:command|cmd|script)>/i)
                ?? argsJson.match(/<(?:command|cmd|script)>\s*([^\n\r<]+)/i);
            return match?.[1]?.replace(/\s+/g, ' ').trim() || undefined;
        }
    }

    isTranscriptShellTool(toolName: string): boolean {
        const name = toolName.toLowerCase();
        return name.includes('bash') || name.includes('shell') || name.includes('terminal') || name.includes('run_');
    }

    isTranscriptVerificationCommand(command: string): boolean {
        return /\b(test|spec|check|lint|compile|build|typecheck|tsc|vitest|jest|mocha|playwright|pytest|cargo test|go test)\b/i.test(command);
    }

    transcriptToolResultFailed(result: string | undefined, toolName?: string): boolean {
        return isAgentToolResultFailure(result, { toolName });
    }

    /** A finished write tool call whose approval was refused or whose result failed: the file was not changed. */
    transcriptToolCallDidNotChangeFile(segment: { readonly name?: string; readonly finished: boolean; readonly result?: string }): boolean {
        if (!segment.finished || !segment.result?.trim()) {
            return false;
        }
        // Not `transcriptToolResultFailed`: its keyword scan reads the edited-file snippet a successful Edit quotes.
        return isTranscriptToolCallRejected(segment.result) || isTranscriptWriteToolFailed(segment.result);
    }

    shouldOpenTranscriptToolDetails(segment: { readonly name?: string; readonly finished: boolean; readonly result?: string }): boolean {
        return shouldOpenTranscriptToolDetailsSegment({
            finished: segment.finished,
            resultFailed: this.transcriptToolResultFailed(segment.result, segment.name),
        });
    }

    compactTranscriptCommand(command: string): string {
        const clean = command.replace(/\s+/g, ' ').trim();
        return clean.length > 72 ? `${clean.slice(0, 69)}…` : clean;
    }

    formatTranscriptToolResult(result: string): string {
        return this.stripTranscriptLineNumberPrefixes(this.contentUi.cleanTranscriptDisplayText(result));
    }

    stripTranscriptLineNumberPrefixes(text: string): string {
        const lines = text.split('\n');
        const stripped = lines.map(line => line.replace(/^\s*\d+[→:|]\s?/, ''));
        return stripped.some((line, index) => line !== lines[index]) ? stripped.join('\n') : text;
    }

    isTranscriptPureReadTool(toolName: string): boolean {
        const name = toolName.toLowerCase();
        if (name.includes('grep') || name.includes('search') || name.includes('glob')
            || name.includes('list') || name.includes('ls')) {
            return false;
        }
        return name === 'read' || name.endsWith('_read') || /\bread\b/.test(name);
    }

    extractTranscriptToolFullPath(argsJson: string): string | undefined {
        return extractToolArgFilePath(argsJson);
    }

    splitTranscriptFilePath(path: string): { fileName: string; dirPath: string } {
        const clean = path.replace(/\\/g, '/').replace(/^\.?\//, '');
        const parts = clean.split('/').filter(Boolean);
        const fileName = parts.pop() ?? clean;
        const dirParts = parts.length > 3 ? parts.slice(-2) : parts;
        return { fileName, dirPath: dirParts.join('/') };
    }

    countTranscriptResultLines(result: string): number {
        const clean = this.stripTranscriptLineNumberPrefixes(this.contentUi.cleanTranscriptDisplayText(result));
        return clean ? clean.split('\n').length : 0;
    }

    shouldShowTranscriptToolResultBody(
        segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>,
        kind: string,
    ): boolean {
        if (!segment.result?.trim()) {
            return false;
        }
        if (this.isTranscriptPureReadTool(segment.name)) {
            return false;
        }
        return kind === 'searching' || kind === 'editing' || kind === 'tool' || kind === 'terminal' || kind === 'mcp';
    }

    compactTranscriptPath(path: string): string {
        const clean = path.replace(/\\/g, '/').replace(/^\.?\//, '');
        const parts = clean.split('/').filter(Boolean);
        return parts.length > 3 ? parts.slice(-3).join('/') : clean;
    }

    resolveTranscriptToolKind(toolName: string | undefined): string {
        if (isTranscriptWebSearchTool(toolName)) {
            return 'tool';
        }
        const name = (toolName ?? 'tool').toLowerCase();
        if (name.includes('mcp') || name === 'callmcptool' || name.startsWith('mcp_')) {
            return 'mcp';
        }
        if (name.includes('bash') || name.includes('shell') || name.includes('terminal') || name.includes('run_')) {
            return 'terminal';
        }
        if (name.includes('todo')) {
            return 'todo';
        }
        if (name.includes('write') || name.includes('edit') || name.includes('patch') || name.includes('replace')) {
            return 'editing';
        }
        if (name.includes('grep') || name.includes('search') || name.includes('glob')) {
            return 'searching';
        }
        if (name.includes('read') || name.includes('list') || name.includes('ls')) {
            return 'reading';
        }
        return 'tool';
    }

    extractTranscriptToolShortArg(argsJson: string): string | undefined {
        try {
            const args = JSON.parse(argsJson) as Record<string, unknown>;
            const value = typeof args.command === 'string' ? args.command
                : typeof args.path === 'string' ? args.path
                    : typeof args.file_path === 'string' ? args.file_path
                        : typeof args.pattern === 'string' ? args.pattern
                            : typeof args.query === 'string' ? args.query
                                : undefined;
            if (!value?.trim()) {
                return undefined;
            }
            const clean = value.trim().replace(/\s+/g, ' ');
            return clean.length > 56 ? `${clean.slice(0, 53)}…` : clean;
        } catch {
            const clean = (argsJson ?? '').trim().replace(/\s+/g, ' ');
            if (!clean || clean === '{}') {
                return undefined;
            }
            return clean.length > 56 ? `${clean.slice(0, 53)}…` : clean;
        }
    }
}
