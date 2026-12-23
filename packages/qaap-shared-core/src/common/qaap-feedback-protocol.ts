// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

export { QAAP_HANDOFF_FEEDBACK_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

/** `GET` (inbox for operators) and `POST` (send) of the in-app feedback. */
export const QAAP_FEEDBACK_API_PATH = '/qaap/api/feedback';

export const QAAP_FEEDBACK_KINDS = ['problem', 'idea', 'other'] as const;
export type QaapFeedbackKind = typeof QAAP_FEEDBACK_KINDS[number];

/** Where the text came from: the browser, or the desktop app (forwarded to the cloud). */
/** `server`: a notice from the server itself (its disk is filling up), not a message from a person. */
export type QaapFeedbackSource = 'web' | 'desktop' | 'server';

export const QAAP_FEEDBACK_MAX_TEXT_LENGTH = 4000;
export const QAAP_FEEDBACK_MAX_CONTEXT_LENGTH = 300;
/** Stored entries across all users; the oldest done ones go first, then the oldest. */
export const QAAP_FEEDBACK_MAX_STORED_ENTRIES = 2000;
export const QAAP_FEEDBACK_MAX_PER_LOGIN_PER_HOUR = 10;
/** Largest JSON body the feedback routes accept (the text is at most 4000 characters). */
export const QAAP_FEEDBACK_BODY_LIMIT = '16kb';

/** What the app sent about itself, when the user allowed it. Each field is a short plain string. */
export interface QaapFeedbackContext {
    /** Build SHA the page runs (`QAAP_BUILD_SHA`), when the server reported one. */
    readonly build?: string;
    /** `desktop`, `web` or `phone`. */
    readonly surface?: string;
    readonly userAgent?: string;
}

/** The body of `POST {@link QAAP_FEEDBACK_API_PATH}` (and of the desktop's forwarded copy). */
export interface QaapFeedbackRequest {
    readonly kind: QaapFeedbackKind;
    readonly text: string;
    readonly context?: QaapFeedbackContext;
}

/** A stored message. `login` is always the signed-in author, never a value from the body. */
export interface QaapFeedbackEntry {
    readonly id: string;
    readonly login: string;
    readonly kind: QaapFeedbackKind;
    readonly text: string;
    readonly context: QaapFeedbackContext;
    readonly source: QaapFeedbackSource;
    /** Epoch milliseconds. */
    readonly createdAt: number;
    /** Epoch milliseconds, set while the operator has marked the entry done. */
    readonly doneAt?: number;
}

/** `GET {@link QAAP_FEEDBACK_API_PATH}`: the inbox is only listed for operators (`QAAP_OPERATOR_LOGINS`). */
export type QaapFeedbackListResponse =
    | { readonly operator: false }
    | { readonly operator: true; readonly entries: readonly QaapFeedbackEntry[] };

export type QaapFeedbackParseResult =
    | { readonly ok: true; readonly value: QaapFeedbackRequest }
    | { readonly ok: false; readonly error: string };

/** Control characters go; tab and line feed stay (the text is multi-line). */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
const CONTEXT_KEYS = ['build', 'surface', 'userAgent'] as const;

/** Removes control characters except tab and line feed. */
export function cleanQaapFeedbackText(value: string): string {
    return value.replace(CONTROL_CHARACTERS, '');
}

/**
 * Strict parse of a feedback body. Unknown top-level and context fields are dropped; a known field of the wrong type,
 * an unknown kind, or text that is empty (after trimming) or above the limit is refused.
 */
export function parseQaapFeedbackRequest(body: unknown): QaapFeedbackParseResult {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, error: nls.localize('theia/qaap/feedback/bodyObject', 'The body must be a JSON object.') };
    }
    const raw = body as Record<string, unknown>;
    const kind = raw.kind;
    if (typeof kind !== 'string' || !(QAAP_FEEDBACK_KINDS as readonly string[]).includes(kind)) {
        return { ok: false, error: nls.localize('theia/qaap/feedback/kind', '"kind" must be problem, idea or other.') };
    }
    if (typeof raw.text !== 'string') {
        return { ok: false, error: nls.localize('theia/qaap/feedback/text', 'Write a message first.') };
    }
    const text = cleanQaapFeedbackText(raw.text).trim();
    if (text.length === 0) {
        return { ok: false, error: nls.localize('theia/qaap/feedback/text', 'Write a message first.') };
    }
    if (text.length > QAAP_FEEDBACK_MAX_TEXT_LENGTH) {
        return { ok: false, error: nls.localize('theia/qaap/feedback/textTooLong', 'The message is longer than {0} characters.', QAAP_FEEDBACK_MAX_TEXT_LENGTH) };
    }
    const context = parseContext(raw.context);
    if (!context.ok) {
        return context;
    }
    return { ok: true, value: { kind: kind as QaapFeedbackKind, text, ...(context.value ? { context: context.value } : {}) } };
}

/** Context fields are cleaned and capped; an absent or null context is fine. */
function parseContext(raw: unknown): { ok: true; value?: QaapFeedbackContext } | { ok: false; error: string } {
    if (raw === undefined || raw === null) {
        return { ok: true };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: nls.localize('theia/qaap/feedback/context', '"context" must be an object.') };
    }
    const fields = raw as Record<string, unknown>;
    const context: Record<string, string> = {};
    for (const key of CONTEXT_KEYS) {
        const value = fields[key];
        if (value === undefined || value === null) {
            continue;
        }
        if (typeof value !== 'string') {
            return { ok: false, error: nls.localize('theia/qaap/feedback/contextField', 'Each context field must be text.') };
        }
        const cleaned = cleanQaapFeedbackText(value).trim().slice(0, QAAP_FEEDBACK_MAX_CONTEXT_LENGTH);
        if (cleaned) {
            context[key] = cleaned;
        }
    }
    return Object.keys(context).length ? { ok: true, value: context as QaapFeedbackContext } : { ok: true };
}
