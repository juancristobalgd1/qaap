// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { checkQaapHarnessEnvName } from './qaap-harness-launch-settings';

/** Settings → Environment variables API (`GET|PUT|DELETE`, plus `POST …/import`). JSON only; values never come back. */
export const QAAP_ENV_VARS_API_PATH = '/qaap/api/env-vars';
export const QAAP_ENV_VARS_IMPORT_PATH = `${QAAP_ENV_VARS_API_PATH}/import`;

/** Scope of the variables every project gets. A project scope is its canonical identity, `github:owner/repo`. */
export const QAAP_ENV_VARS_ALL_PROJECTS_SCOPE = 'all';

export const QAAP_ENV_VARS_MAX_PER_SCOPE = 100;
export const QAAP_ENV_VARS_VALUE_MAX_BYTES = 32 * 1024;
export const QAAP_ENV_VARS_NAME_MAX_LENGTH = 128;
/** Size of the `.env` text one import request may carry. */
export const QAAP_ENV_VARS_IMPORT_MAX_BYTES = 512 * 1024;

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROJECT_SCOPE_PATTERN = /^github:[a-z0-9._-]+\/[a-z0-9._-]+$/;

/** Variables the host (or the platform) owns and a user value must never replace, whatever their case. */
const RESERVED_NAMES = new Set(['PATH', 'HOME', 'NODE_OPTIONS', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR', 'PWD']);
const RESERVED_PREFIXES = ['DYLD_', 'LD_', 'QAAP_', 'THEIA_', 'ELECTRON_'];

export type QaapEnvVarNameIssue =
    /** Not `^[A-Za-z_][A-Za-z0-9_]*$` or longer than {@link QAAP_ENV_VARS_NAME_MAX_LENGTH}. */
    | 'invalid'
    /** A name the platform manages: PATH, HOME, NODE_OPTIONS, loader hooks, Qaap's own and the provider credentials. */
    | 'reserved';

/**
 * What the browser can check before it asks: the name pattern and the generic reserved names. The backend repeats
 * this check and also refuses the operator/provider credential names it strips from agent environments.
 */
export function checkQaapEnvVarName(name: string): QaapEnvVarNameIssue | undefined {
    if (typeof name !== 'string' || name.length > QAAP_ENV_VARS_NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
        return 'invalid';
    }
    const upper = name.toUpperCase();
    if (RESERVED_NAMES.has(upper) || RESERVED_PREFIXES.some(prefix => upper.startsWith(prefix))
        || checkQaapHarnessEnvName(upper) === 'denied') {
        return 'reserved';
    }
    return undefined;
}

export function isQaapEnvVarScope(scope: unknown): scope is string {
    return scope === QAAP_ENV_VARS_ALL_PROJECTS_SCOPE || (typeof scope === 'string' && PROJECT_SCOPE_PATTERN.test(scope));
}

/** `github:owner/repo` (lower-case) of a project card's repository; the scope its variables are stored under. */
export function qaapEnvVarProjectScope(owner: string, repo: string): string | undefined {
    const scope = `github:${owner}/${repo}`.toLowerCase();
    return PROJECT_SCOPE_PATTERN.test(scope) ? scope : undefined;
}

/** Browser-safe view of a variable: its name and metadata, never its value. */
export interface QaapEnvVarSummary {
    readonly name: string;
    readonly scope: string;
    /** Always true for a stored variable; the value itself never leaves the backend. */
    readonly hasValue: true;
    readonly updatedAt: number;
}

export interface QaapEnvVarList {
    readonly scope: string;
    /** Sorted by name. */
    readonly variables: readonly QaapEnvVarSummary[];
    readonly limit: number;
}

export interface QaapEnvVarUpsertRequest {
    readonly scope: string;
    readonly name: string;
    /** Required for a new variable; omitted on an edit that keeps the stored value. */
    readonly value?: string;
    /** The stored name this edit renames (the variable keeps its value unless `value` is given). */
    readonly renameFrom?: string;
}

export interface QaapEnvVarImportRequest {
    readonly scope: string;
    /** The text of a `.env` file. */
    readonly content: string;
    /** False (default): a dry run that only reports. True: stores the importable entries. */
    readonly apply?: boolean;
}

export type QaapEnvVarImportStatus = 'new' | 'overwrite' | 'invalid' | 'reserved' | 'too-large' | 'over-limit';

export interface QaapEnvVarImportEntry {
    readonly name: string;
    readonly status: QaapEnvVarImportStatus;
    readonly line: number;
}

export interface QaapEnvVarImportResult {
    readonly applied: boolean;
    readonly entries: readonly QaapEnvVarImportEntry[];
    /** Lines the parser could not read (no `=`, an unterminated quote). */
    readonly skippedLines: readonly number[];
}

export interface QaapDotEnvEntry {
    readonly name: string;
    readonly value: string;
    /** 1-based line the entry starts on. */
    readonly line: number;
}

export interface QaapDotEnvParseResult {
    /** Last write wins for a repeated name. */
    readonly entries: readonly QaapDotEnvEntry[];
    readonly skippedLines: readonly number[];
}

const DOUBLE_QUOTE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', '$': '$' };

/**
 * Parses the text of a `.env` file: `KEY=value`, `export KEY=value`, `#` comments (whole-line and, for an unquoted
 * value, after whitespace), blank lines, single quotes (literal) and double quotes (`\n \r \t \" \\` escapes), both
 * of which may span lines. No variable expansion: a value is taken literally. Names are not validated here.
 */
export function parseQaapDotEnv(content: string): QaapDotEnvParseResult {
    const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
    const entries = new Map<string, QaapDotEnvEntry>();
    const skipped: number[] = [];
    for (let index = 0; index < lines.length; index++) {
        const raw = lines[index];
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        const declaration = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(trimmed);
        if (!declaration) {
            skipped.push(index + 1);
            continue;
        }
        const name = declaration[1];
        const rest = declaration[2].replace(/^\s+/, '');
        const quote = rest[0];
        let value: string;
        if (quote === '"' || quote === '\'') {
            const parsed = readQuoted(lines, index, rest.slice(1), quote);
            if (!parsed) {
                skipped.push(index + 1);
                continue;
            }
            value = parsed.value;
            index = parsed.lastLine;
        } else {
            value = rest.replace(/\s+#.*$/, '').trim();
        }
        entries.delete(name);
        entries.set(name, { name, value, line: index + 1 });
    }
    return { entries: [...entries.values()], skippedLines: skipped };
}

function readQuoted(lines: readonly string[], startLine: number, firstChunk: string, quote: string): { value: string; lastLine: number } | undefined {
    let value = '';
    let chunk = firstChunk;
    for (let line = startLine; line < lines.length; line++) {
        for (let position = 0; position < chunk.length; position++) {
            const char = chunk[position];
            if (char === quote) {
                return { value, lastLine: line };
            }
            if (quote === '"' && char === '\\' && position + 1 < chunk.length) {
                const next = chunk[position + 1];
                const escaped = DOUBLE_QUOTE_ESCAPES[next];
                value += escaped ?? `\\${next}`;
                position++;
            } else {
                value += char;
            }
        }
        if (line + 1 >= lines.length) {
            return undefined;
        }
        value += '\n';
        chunk = lines[line + 1];
    }
    return undefined;
}
