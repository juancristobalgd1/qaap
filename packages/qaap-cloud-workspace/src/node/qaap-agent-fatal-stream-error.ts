// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Which stream of the agent process a chunk came from. */
export type QaapAgentStreamOrigin = 'stdout' | 'stderr';

/**
 * The account or model failure a live stream reported. `unknown` is only for a Codex `turn.failed` whose text matches no
 * known pattern: that event ends the turn on its own, so the run is stopped without a sign-in, quota or model reading.
 */
export type QaapAgentFatalStreamErrorKind = 'auth' | 'quota' | 'model_unavailable' | 'unknown';

export interface QaapAgentFatalStreamError {
    readonly kind: QaapAgentFatalStreamErrorKind;
    readonly message: string;
}

/** A stderr line longer than this is not a log line that states a failure; it is ignored. */
const MAX_FATAL_STDERR_LINE_LENGTH = 2000;
/** Pending partial line kept between chunks; a longer one is dropped. */
const MAX_PENDING_LINE_LENGTH = 64 * 1024;
/** Longest raw event text shown as the message when a `turn.failed` event carries no message. */
const MAX_FALLBACK_MESSAGE_LENGTH = 500;

const AUTH_PATTERNS: readonly RegExp[] = [
    /\b401\b.*\bunauthori[sz]ed\b/i,
    /\bmissing bearer\b/i,
    /\binvalid_api_key\b|\binvalid api key\b|\bincorrect api key\b/i,
    /\bnot logged in\b/i,
    /\bplease run\b.*\blogin\b/i,
    /\brun\s+`?\/login\b/i,
    /\bauthentication (?:failed|required)\b/i,
    /\b(?:access|auth|oauth|session|refresh|id)[ _-]?token (?:has )?expired\b/i,
    /\brefresh token (?:expired|invalid)\b/i,
];
const QUOTA_PATTERNS: readonly RegExp[] = [
    /\binsufficient_quota\b|\bexceeded your current quota\b/i,
    /\bcredit balance is too low\b|\binsufficient credits\b/i,
    /\b(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:\w+\s+)?usage limit\b/i,
];
const MODEL_NOT_FOUND_CODE = /\bmodel_not_found\b/i;
/** A model phrase counts only when the same line says it is an error or a status, so a tool's "model card not found" does not. */
const MODEL_MISSING_PHRASE = /\bmodel\b.{0,200}?\b(?:does not exist|not found|is not supported)\b/i;
const MODEL_ERROR_CONTEXT = /\b(?:error|status)\b|^error/i;
/** A top-level JSON event whose type is a failure: `codex exec --json` prints `error` and `turn.failed`. */
const FAILURE_EVENT_TYPE = /"type"\s*:\s*"(?:error|turn\.failed)"/;

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
    return patterns.some(pattern => pattern.test(text));
}

/** Account and model readings only. A 429 or a transient rate limit is not one: the CLIs retry those on their own. */
function classifyFatalText(text: string): QaapAgentFatalStreamErrorKind | undefined {
    if (matchesAny(text, AUTH_PATTERNS)) {
        return 'auth';
    }
    if (matchesAny(text, QUOTA_PATTERNS)) {
        return 'quota';
    }
    if (MODEL_NOT_FOUND_CODE.test(text)
        || (MODEL_MISSING_PHRASE.test(text) && MODEL_ERROR_CONTEXT.test(text))) {
        return 'model_unavailable';
    }
    return undefined;
}

interface AgentFailureEventLike {
    readonly type?: string;
    readonly message?: string;
    readonly error?: { readonly message?: string };
}

/**
 * Reads one complete line of an agent stream and reports it when it is a fatal account or model failure.
 * stderr: a plain line is fatal only on an unambiguous sign-in, quota or model phrase.
 * stdout: only a top-level JSON `error` or `turn.failed` event counts. Items (command output, tool results) are never read:
 * an agent that runs `curl` and sees a 401 has not failed its turn.
 */
export function detectAgentFatalStreamError(line: string, origin: QaapAgentStreamOrigin): QaapAgentFatalStreamError | undefined {
    const trimmed = line.trim();
    if (!trimmed) {
        return undefined;
    }
    if (origin === 'stderr') {
        if (trimmed.length > MAX_FATAL_STDERR_LINE_LENGTH) {
            return undefined;
        }
        const kind = classifyFatalText(trimmed);
        return kind ? { kind, message: trimmed } : undefined;
    }
    if (!trimmed.startsWith('{') || !FAILURE_EVENT_TYPE.test(trimmed)) {
        return undefined;
    }
    let event: AgentFailureEventLike;
    try {
        event = JSON.parse(trimmed) as AgentFailureEventLike;
    } catch {
        return undefined;
    }
    const message = (event.message ?? event.error?.message ?? '').trim();
    if (event.type === 'turn.failed') {
        const text = message || trimmed.slice(0, MAX_FALLBACK_MESSAGE_LENGTH);
        return { kind: classifyFatalText(text) ?? 'unknown', message: text };
    }
    if (event.type === 'error') {
        const kind = message ? classifyFatalText(message) : undefined;
        return kind ? { kind, message } : undefined;
    }
    return undefined;
}

/** Feeds one stream of an agent process and reports the first fatal account or model error, once. */
export interface QaapAgentFatalStreamErrorWatcher {
    /** Returns the fatal error the first time a complete line of this stream carries one. */
    push(chunk: string): QaapAgentFatalStreamError | undefined;
}

/** One watcher per stream: a partial stdout line must never be joined with the next stderr chunk. */
export function createAgentFatalStreamErrorWatcher(origin: QaapAgentStreamOrigin): QaapAgentFatalStreamErrorWatcher {
    let pending = '';
    let reported = false;
    return {
        push(chunk: string): QaapAgentFatalStreamError | undefined {
            if (reported) {
                return undefined;
            }
            const lines = `${pending}${chunk}`.split('\n');
            pending = lines.pop() ?? '';
            if (pending.length > MAX_PENDING_LINE_LENGTH) {
                pending = '';
            }
            for (const line of lines) {
                const error = detectAgentFatalStreamError(line, origin);
                if (error) {
                    reported = true;
                    return error;
                }
            }
            return undefined;
        },
    };
}
