// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isAgentBillingFailureText, isAgentQuotaOrRateLimitText } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { isOpencodeServerErrorText } from '../common/qaap-agent-model-fallback';

/** Pending partial stderr line kept between chunks; longer than this is not a log line we need. */
const MAX_PENDING_STDERR_LENGTH = 64 * 1024;

const OPENCODE_ERROR_LEVEL = /\blevel=ERROR\b|^ERROR\b/;
const OPENCODE_STREAM_ERROR_MESSAGE = /\bmessage="stream error"/;
/** The main agent turn; the `small=true` title request is not a reason to stop the task. */
const OPENCODE_MAIN_TURN = /\bsmall=false\b/;
const OPENCODE_ERROR_FIELD = /\berror\.error="((?:[^"\\]|\\.)*)"/;

/**
 * Returns the provider error when an OpenCode `--print-logs` line reports that the main turn's
 * stream failed on a quota, usage limit, rate limit or an account without credits / model access. OpenCode keeps the CLI alive after such an
 * error and prints nothing on stdout in `--format json` mode, so the runner must stop the run.
 */
export function detectOpencodeFatalStreamError(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('{')) {
        return undefined;
    }
    if (!OPENCODE_ERROR_LEVEL.test(trimmed)
        || !OPENCODE_STREAM_ERROR_MESSAGE.test(trimmed)
        || !OPENCODE_MAIN_TURN.test(trimmed)) {
        return undefined;
    }
    const match = OPENCODE_ERROR_FIELD.exec(trimmed);
    if (!match) {
        return undefined;
    }
    const error = match[1].replace(/\\(.)/g, '$1').trim();
    return error && (isAgentQuotaOrRateLimitText(error) || isAgentBillingFailureText(error)) ? error : undefined;
}

/** A plain (non-JSON) CLI line `Error: {"name":"UnknownError",…}`, what `opencode run` prints without `--format json`. */
const OPENCODE_PLAIN_ERROR_LINE = /^Error:\s*/;
const OPENCODE_FALLBACK_SERVER_ERROR_TEXT = 'OpenCode reported an unexpected server error.';

/**
 * Follows OpenCode's stdout and stderr and reports whether the turn ended on its server-side model error
 * (`UnknownError` / "Unexpected server error"). `opencode run` prints that error and exits 0 (seen Dec 2026 with
 * `ling-3.0-flash-fin-free`: ~8 s, exit 0), so the exit code alone cannot tell a failed turn from a finished one.
 * Same contract as the Pi watcher: the latest evidence decides, and any later assistant activity (text, a tool,
 * a new step) means the CLI recovered and clears the error.
 */
export interface OpencodeSessionErrorWatcher {
    /** Feeds a chunk of one stream (use one watcher per stream); a line split across chunks is joined before it is read. */
    push(chunk: string): void;
    /** The error text when the turn's latest evidence is the server error, otherwise undefined. */
    finalError(): string | undefined;
}

export function createOpencodeSessionErrorWatcher(): OpencodeSessionErrorWatcher {
    // One watcher per stream: a partial line of stdout must not be joined with the next chunk of stderr.
    let pending = '';
    let finalError: string | undefined;
    const consumeLine = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed) {
            return;
        }
        if (!trimmed.startsWith('{')) {
            if (OPENCODE_PLAIN_ERROR_LINE.test(trimmed) && isOpencodeServerErrorText(trimmed)) {
                finalError = trimmed.replace(OPENCODE_PLAIN_ERROR_LINE, '').trim();
            }
            return;
        }
        let event: { readonly type?: string; readonly error?: { readonly name?: string; readonly data?: { readonly message?: string }; readonly message?: string } };
        try {
            event = JSON.parse(trimmed);
        } catch {
            return;
        }
        if (event.type === 'error') {
            const message = event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? '';
            if (isOpencodeServerErrorText(message) || isOpencodeServerErrorText(event.error?.name)) {
                finalError = message.trim() || OPENCODE_FALLBACK_SERVER_ERROR_TEXT;
            }
            return;
        }
        if (event.type === 'text' || event.type === 'tool_use' || event.type === 'step_start') {
            finalError = undefined;
        }
    };
    return {
        push(chunk: string): void {
            const lines = `${pending}${chunk}`.split('\n');
            pending = lines.pop() ?? '';
            if (pending.length > MAX_PENDING_STDERR_LENGTH) {
                pending = '';
            }
            for (const line of lines) {
                consumeLine(line);
            }
        },
        finalError(): string | undefined {
            return finalError;
        },
    };
}

/** Feeds OpenCode stderr chunks and reports the first fatal stream error, once. */
export interface OpencodeFatalStderrWatcher {
    /** Returns the fatal error text the first time a complete stderr line carries one. */
    push(chunk: string): string | undefined;
}

export function createOpencodeFatalStderrWatcher(): OpencodeFatalStderrWatcher {
    let pending = '';
    let reported = false;
    return {
        push(chunk: string): string | undefined {
            if (reported) {
                return undefined;
            }
            const lines = `${pending}${chunk}`.split('\n');
            pending = lines.pop() ?? '';
            if (pending.length > MAX_PENDING_STDERR_LENGTH) {
                pending = '';
            }
            for (const line of lines) {
                const error = detectOpencodeFatalStreamError(line);
                if (error) {
                    reported = true;
                    return error;
                }
            }
            return undefined;
        },
    };
}
