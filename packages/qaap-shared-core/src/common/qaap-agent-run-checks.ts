// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/** A check the agent ran itself, read from the totals its tool printed: numbers only, never what the agent says about it. */
export interface QaapAgentRunCheck {
    readonly kind: 'tests' | 'lint';
    /** The folder it ran in, relative to the project; absent for the project itself. */
    readonly folder?: string;
    readonly passed?: number;
    readonly failed: number;
}

interface CheckedMessage {
    readonly role: string;
    readonly traceEvents?: readonly QaapTranscriptTraceEventDTO[];
}

const TEST_COMMAND = /\b(?:mocha|jest|vitest|pytest|(?:npm|pnpm|yarn|bun|lerna)\s+(?:run\s+)?test\w*|lerna run test|node --test|go test|cargo test)\b/;
const LINT_COMMAND = /\b(?:eslint|(?:npm|pnpm|yarn|bun)\s+run\s+lint)\b/;
const EDIT_TOOL = /^(?:edit|multiedit|write|apply_patch|str_replace|create)/i;
/** A shell command that writes files: an in-place edit, a script, a redirection to a file of the project, or Git putting other content there. */
const SHELL_WRITE = new RegExp([
    /\bsed\s+(?:-\w+\s+)*-\w*i/, /\bperl\s+-\w*i/, /\btee\s+(?!\/)/, /\b(?:python3?|node|ruby)\b[^|;&]*<</, /\b(?:mv|cp|rm|patch|apply_patch)\s/, /--fix\b/,
    /\bgit\s+(?:apply|checkout|restore|reset|stash|merge|rebase|cherry-pick|pull)\b/, /(?:^|[^\d&>=-])>{1,2}\s*(?![&/>\s])[\w."'$]/,
].map(pattern => pattern.source).join('|'));
const FOLDER = /(?:^|[\s;&|"'(])cd\s+["']?((?!\/|\.\.)[\w@][\w@./-]*)/;

/**
 * The checks an agent ran over its turns, the last result of each. One test run again on its own does not stand for the whole
 * suite, unless it fails. A change of files drops the results before it, and a run that ends without totals the one it repeats:
 * nothing old is shown as the state of the code.
 */
export function listQaapAgentRunChecks(messages: readonly CheckedMessage[]): QaapAgentRunCheck[] {
    const checks = new Map<string, QaapAgentRunCheck>();
    for (const message of messages) {
        for (const event of message.role === 'agent' ? message.traceEvents ?? [] : []) {
            if (event.type !== 'tool_call') {
                continue;
            }
            if (EDIT_TOOL.test(event.name)) {
                // `.qaap/` holds notes and the files of a conflict, which Qaap merges itself.
                if (!event.args?.includes('.qaap/')) {
                    checks.clear();
                }
                continue;
            }
            const command = commandOf(event.args);
            if (SHELL_WRITE.test(command)) {
                checks.clear();
            }
            const kind = TEST_COMMAND.test(command) ? 'tests' : LINT_COMMAND.test(command) ? 'lint' : undefined;
            if (!kind) {
                continue;
            }
            const folder = folderOf(command);
            const key = `${kind}|${folder ?? ''}`;
            const check = readCheck(kind, folder, event.result ?? '');
            if (!check) {
                checks.delete(key);
            } else {
                const before = checks.get(key);
                if (!before || check.failed > 0 || check.kind === 'lint' || totalOf(check) >= totalOf(before)) {
                    checks.delete(key);
                    checks.set(key, check);
                }
            }
        }
    }
    return [...checks.values()];
}

const totalOf = (check: QaapAgentRunCheck): number => (check.passed ?? 0) + check.failed;

function commandOf(args: string | undefined): string {
    try {
        const parsed = JSON.parse(args ?? '') as { command?: unknown; cmd?: unknown };
        const command = parsed.command ?? parsed.cmd;
        return typeof command === 'string' ? command : Array.isArray(command) ? command.join(' ') : '';
    } catch {
        return '';
    }
}

function folderOf(command: string): string | undefined {
    const folder = FOLDER.exec(command)?.[1].replace(/\/+$/, '');
    return folder && !folder.split('/').includes('..') ? folder : undefined;
}

function readCheck(kind: QaapAgentRunCheck['kind'], folder: string | undefined, result: string): QaapAgentRunCheck | undefined {
    const where = folder ? { folder } : {};
    if (kind === 'tests') {
        const passed = lastNumber(result, /(\d+)\s+(?:passing|passed)\b/g) ?? lastNumber(result, /^# pass (\d+)/gm);
        const failed = lastNumber(result, /(\d+)\s+(?:failing|failed)\b/g) ?? lastNumber(result, /^# fail (\d+)/gm);
        return passed === undefined && failed === undefined ? undefined
            : { kind: 'tests', ...where, ...(passed !== undefined ? { passed } : {}), failed: failed ?? 0 };
    }
    const errors = lastNumber(result, /\((\d+) errors?, \d+ warnings?\)/g);
    return errors === undefined ? undefined : { kind: 'lint', ...where, failed: errors };
}

function lastNumber(text: string, pattern: RegExp): number | undefined {
    const matches = [...text.matchAll(pattern)];
    return matches.length > 0 ? Number(matches[matches.length - 1][1]) : undefined;
}
