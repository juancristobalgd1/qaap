// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { parseQaapClaudePromptSuggestionLine } from '@theia/qaap-shared-core/lib/common/qaap-prompt-suggestion';
import { findExecutableOnPath } from './qaap-trusted-executable';

/**
 * Claude Code's `--prompt-suggestions`: in print mode with stream-json output, after a turn the CLI emits one
 * `{"type":"prompt_suggestion","suggestion":…}` line AFTER the `result` line (none on a first or failed turn, in
 * plan mode or near a usage limit). The explicit `true` keeps the optional value from taking the next argument.
 */
export const QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG = '--prompt-suggestions true';

/** First Claude Code release with `--prompt-suggestions` (2.1.153 lacks it; production pins 2.1.261). */
export const QAAP_CLAUDE_PROMPT_SUGGESTIONS_MIN_VERSION = '2.1.154';

/** `0`/`false`/`off` turns the flag off; `1`/`true`/`on` passes it even when the CLI version cannot be read. */
export const QAAP_CLAUDE_PROMPT_SUGGESTIONS_ENV = 'QAAP_CLAUDE_PROMPT_SUGGESTIONS';

/**
 * How long the CLI may keep running after its `result` to send the suggestion. The prediction is one more
 * model call (measured 4–11 s); the turn itself is already settled, so this only bounds the leftover process.
 */
export const QAAP_PROMPT_SUGGESTION_WAIT_MS = 20_000;

/** True when `command` asked Claude Code for a prompt suggestion (see {@link QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG}). */
export function commandRequestsQaapPromptSuggestions(command: string | undefined): boolean {
    return !!command && /(^|\s)--prompt-suggestions\s+true(\s|$)/.test(command);
}

/** Numeric `a.b.c` comparison; `undefined` when either side is not a version. */
export function compareQaapCliVersions(left: string, right: string): number | undefined {
    const parse = (value: string): number[] | undefined => {
        const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
        return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
    };
    const a = parse(left);
    const b = parse(right);
    if (!a || !b) {
        return undefined;
    }
    for (let index = 0; index < 3; index++) {
        if (a[index] !== b[index]) {
            return a[index] - b[index];
        }
    }
    return 0;
}

/** Reads a file as UTF-8, or `undefined`. */
export type QaapClaudeVersionFileReader = (file: string) => string | undefined;

const readTextFile: QaapClaudeVersionFileReader = file => {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return undefined;
    }
};

const SEMVER_NAME = /^\d+\.\d+\.\d+$/;

/**
 * Version of the Claude Code CLI at `binaryPath` (already resolved through symlinks), read from disk without
 * running it: the native installer names the binary after its version (`…/claude/versions/2.1.346`), Homebrew
 * puts it in a version directory, and npm ships it inside the `@anthropic-ai/claude-code` package.
 */
export function readQaapClaudeCliVersion(binaryPath: string, readFile: QaapClaudeVersionFileReader = readTextFile): string | undefined {
    const base = path.basename(binaryPath);
    if (SEMVER_NAME.test(base)) {
        return base;
    }
    let directory = path.dirname(binaryPath);
    if (SEMVER_NAME.test(path.basename(directory))) {
        return path.basename(directory);
    }
    for (let depth = 0; depth < 4; depth++) {
        const manifest = readFile(path.join(directory, 'package.json'));
        if (manifest) {
            try {
                const parsed = JSON.parse(manifest) as { name?: unknown; version?: unknown };
                if (typeof parsed.name === 'string' && parsed.name.startsWith('@anthropic-ai/claude-code')
                    && typeof parsed.version === 'string' && SEMVER_NAME.test(parsed.version)) {
                    return parsed.version;
                }
            } catch {
                // Not a manifest we understand: keep walking up.
            }
        }
        const parent = path.dirname(directory);
        if (parent === directory) {
            break;
        }
        directory = parent;
    }
    return undefined;
}

/**
 * Whether the `claude` on PATH accepts `--prompt-suggestions`. An unknown flag would fail every Claude turn, so an
 * unreadable version means "no" (unless the env forces it). Only files are read, nothing runs; the answer is kept per
 * binary (path, size, mtime), so an update of the CLI is picked up on the next turn.
 */
export class QaapClaudePromptSuggestionSupport {

    static readonly shared = new QaapClaudePromptSuggestionSupport();

    protected readonly results = new Map<string, boolean>();

    constructor(
        protected readonly resolveBinary: (env: NodeJS.ProcessEnv) => string | undefined = env => findExecutableOnPath('claude', env.PATH ?? ''),
        protected readonly readFile: QaapClaudeVersionFileReader = readTextFile,
    ) { }

    supports(env: NodeJS.ProcessEnv = process.env): boolean {
        const setting = env[QAAP_CLAUDE_PROMPT_SUGGESTIONS_ENV]?.trim().toLowerCase();
        if (setting === '0' || setting === 'false' || setting === 'off') {
            return false;
        }
        const forced = setting === '1' || setting === 'true' || setting === 'on';
        const binary = this.resolveBinary(env);
        if (!binary) {
            return forced;
        }
        let real = binary;
        let key = binary;
        try {
            real = fs.realpathSync(binary);
            const stat = fs.statSync(real);
            key = `${real}\0${stat.size}\0${stat.mtimeMs}`;
        } catch {
            // Keep the unresolved path; the version read below simply finds nothing.
        }
        let supported = this.results.get(key);
        if (supported === undefined) {
            const version = readQaapClaudeCliVersion(real, this.readFile);
            supported = !!version && (compareQaapCliVersions(version, QAAP_CLAUDE_PROMPT_SUGGESTIONS_MIN_VERSION) ?? -1) >= 0;
            this.results.set(key, supported);
        }
        return supported || forced;
    }
}

/** Collects the `prompt_suggestion` line of a Claude Code stream-json stdout, chunk by chunk. */
export class QaapPromptSuggestionWatcher {

    protected buffer = '';
    protected found: string | undefined;

    /** Feeds a stdout chunk; returns the suggestion once its line is complete (and only that once). */
    push(chunk: string): string | undefined {
        if (this.found !== undefined) {
            return undefined;
        }
        this.buffer += chunk;
        let newline = this.buffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.buffer.slice(0, newline);
            this.buffer = this.buffer.slice(newline + 1);
            const suggestion = parseQaapClaudePromptSuggestionLine(line);
            if (suggestion !== undefined) {
                this.found = suggestion;
                this.buffer = '';
                return suggestion;
            }
            newline = this.buffer.indexOf('\n');
        }
        // A suggestion line is short: a huge partial line (a file dump in a tool result) is never one.
        if (this.buffer.length > 1_000_000) {
            this.buffer = '';
        }
        return undefined;
    }

    get suggestion(): string | undefined {
        return this.found;
    }
}
