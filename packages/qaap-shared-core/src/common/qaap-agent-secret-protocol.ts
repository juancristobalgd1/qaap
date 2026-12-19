// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Contract of private secret requests (`request_secret`), Qaaq's counterpart of T3 Code's private secret card.
 *
 * Flow:
 * 1. The agent calls the MCP tool `request_secret` (toolset `secret`, token scope `secret`) with a label, a reason and
 *    optionally several single-line fields. The shim POSTs to {@link QAAP_AGENT_SECRET_API_PATH}`/request`; the backend
 *    parks the call and shows the user a `kind: 'secret'` approval card (metadata only).
 * 2. The user types each value into a masked input and submits it to `POST /qaap/api/agent-approvals/:id/secret`
 *    (or cancels via `/secret-cancel`). Values live ONLY in backend memory, keyed by one-use refs (`qsr_…`).
 * 3. The tool returns the refs, never the values. The agent runs `qaaq-secret exec --stdin REF -- cmd …`; the CLI
 *    consumes the refs (`POST …/consume`, a separate per-task token with scope `secret-consume`), which deletes them,
 *    and hands the values to the child via stdin, a temporary 0400 file or an env var. Reusing a ref fails.
 *
 * Threat model: this stops ACCIDENTAL leaks (chat, transcript, logs, model context). The agent runs as the same uid as
 * the CLI, so a hostile or prompt-injected agent could consume a ref itself; the card says the value is usable by the
 * agent's commands. Values are never persisted; a backend restart drops pending requests and unused refs.
 *
 * Pieces sharing this contract:
 * - `resources/qaap-delegate-mcp.mjs` and `resources/qaaq-secret.mjs` (dependency-free) duplicate the constants; specs
 *   fail if they drift.
 * - `QaapAgentSecretService` / `QaapAgentSecretEndpoint` (qaap-cloud-workspace, node).
 * - The approval store/endpoint (`kind: 'secret'`) and the transcript secret card (qaap-transcript).
 */

/** HTTP base path of the agent-side secret API (shim and CLI). Auth: `x-qaap-delegation-token` header. */
export const QAAP_AGENT_SECRET_API_PATH = '/qaap/api/agent-secret';

export const QAAP_AGENT_SECRET_ROUTES = {
    /** MCP token, scope `secret`. Body {@link QaapSecretRequestInput}. Answers {@link QaapSecretRequestResult}. */
    request: '/request',
    /** CLI token, scope `secret-consume`. Body {@link QaapSecretConsumeInput}. Answers {@link QaapSecretConsumeResult}. */
    consume: '/consume',
    /**
     * CLI request for harnesses without the `qaaq` MCP transport (token scope `secret` on the CLI token). Body
     * {@link QaapSecretRequestInput}. Parks the request WITHOUT holding the HTTP call and answers at once with
     * {@link QaapSecretRequestStartResult}; the CLI then polls {@link QAAP_AGENT_SECRET_ROUTES.wait}.
     */
    start: '/request-start',
    /**
     * Body {@link QaapSecretRequestWaitInput}. Blocks up to `waitSec` (≤ {@link QAAP_SECRET_WAIT_MAX_SEC}) and answers
     * `{ status: 'pending' }`, a {@link QaapSecretRequestResult} (once: a delivered outcome is forgotten), or an error
     * with the usual codes (`cancelled`, `expired`, `aborted`; `used-or-expired` for an unknown or already
     * delivered request id). Same token scope as `start`.
     */
    wait: '/request-wait',
} as const;

/** Longest single `/request-wait` block: short, so a harness shell-tool timeout (often 60 s) never kills the CLI. */
export const QAAP_SECRET_WAIT_MAX_SEC = 25;
/** How long the CLI's `request` keeps waiting before it prints `pending` with the next command (exit 3). */
export const QAAP_SECRET_CLI_DEFAULT_MAX_WAIT_SEC = 40;
/** Exit code of `qaaq-secret request|wait` while the user has not answered yet (run `qaaq-secret wait ID`). */
export const QAAP_SECRET_CLI_EXIT_PENDING = 3;
/** A `request-start` id: 32 lowercase hex chars. */
export const QAAP_SECRET_REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;

export interface QaapSecretRequestStartResult {
    readonly status: 'pending';
    readonly requestId: string;
    readonly expiresAt: number;
}

export interface QaapSecretRequestWaitInput {
    readonly requestId: string;
    readonly waitSec?: number;
}

/** User-side routes, relative to `/qaap/api/agent-approvals/:id`. Session auth + same-origin guard. */
export const QAAP_AGENT_SECRET_SUBMIT_ROUTE = '/secret';
export const QAAP_AGENT_SECRET_CANCEL_ROUTE = '/secret-cancel';

/** MCP tool name (toolset `secret`). */
export const QAAP_AGENT_SECRET_TOOL = 'request_secret';

/**
 * Env vars of the `qaaq-secret` CLI. Named `QAAP_VAULT_*`, never `QAAP_*SECRET*`: `childProcessEnv` strips any
 * `QAAP_*SECRET*` variable from agent processes as backend-only (qaap-child-process-env.ts).
 */
export const QAAP_SECRET_URL_ENV = 'QAAP_VAULT_URL';
export const QAAP_SECRET_TOKEN_FILE_ENV = 'QAAP_VAULT_TOKEN_FILE';
/** Directory (0700, inside the task's staged dir) where `--file` deliveries are written; removed on task cleanup. */
export const QAAP_SECRET_FILE_DIR_ENV = 'QAAP_VAULT_FILE_DIR';

/** Limits. */
export const QAAP_SECRET_MAX_FIELDS = 8;
/** Longest value in UTF-8 bytes. 8 × 2 KiB stays well under {@link QAAP_SECRET_BODY_LIMIT}. */
export const QAAP_SECRET_MAX_VALUE_BYTES = 2048;
export const QAAP_SECRET_BODY_LIMIT = '48kb';
export const QAAP_SECRET_LABEL_MAX = 80;
export const QAAP_SECRET_REASON_MAX = 300;
export const QAAP_SECRET_PLACEHOLDER_MAX = 80;
export const QAAP_SECRET_DEFAULT_TIMEOUT_SEC = 300;
export const QAAP_SECRET_MIN_TIMEOUT_SEC = 30;
/** Below the 600 s MCP tool timeout of Claude (`MCP_TOOL_TIMEOUT`) and Codex (`tool_timeout_sec`). */
export const QAAP_SECRET_MAX_TIMEOUT_SEC = 540;
/** Unused refs die after this, or when the task ends, whichever comes first. */
export const QAAP_SECRET_REF_TTL_MS = 15 * 60_000;
export const QAAP_SECRET_MAX_PENDING_PER_TASK = 3;
export const QAAP_SECRET_FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** `qsr_` + 32 lowercase hex chars. */
export const QAAP_SECRET_REF_PATTERN = /^qsr_[0-9a-f]{32}$/;

export interface QaapSecretFieldSpec {
    readonly name: string;
    readonly label: string;
    readonly placeholder?: string;
    /** false: shown as plain text (e.g. an email). Default true (masked). */
    readonly secret?: boolean;
}

export interface QaapSecretNormalizedField {
    readonly name: string;
    readonly label: string;
    readonly secret: boolean;
    readonly placeholder?: string;
}

/** Body of `POST /request` (the MCP tool arguments). */
export interface QaapSecretRequestInput {
    readonly label: string;
    readonly reason: string;
    readonly placeholder?: string;
    readonly fields?: readonly QaapSecretFieldSpec[];
    readonly timeoutSec?: number;
}

/** Normalized request: always at least one field (a single unnamed request gets field `value`). */
export interface QaapSecretRequestSpec {
    readonly label: string;
    readonly reason: string;
    readonly fields: readonly QaapSecretNormalizedField[];
    readonly timeoutSec: number;
    /** True when the agent passed no `fields` (the result then carries `secretRef`, not `secretRefs`). */
    readonly single: boolean;
}

export type QaapSecretRequestResult =
    | { readonly status: 'provided'; readonly secretRef: string; readonly usage: string }
    | { readonly status: 'provided'; readonly secretRefs: Readonly<Record<string, string>>; readonly usage: string };

export type QaapSecretErrorCode =
    | 'invalid-request' | 'unauthorized' | 'forbidden' | 'too-many' | 'cancelled' | 'expired' | 'aborted'
    | 'used-or-expired' | 'internal';

export const QAAP_SECRET_ERROR_STATUS: Readonly<Record<QaapSecretErrorCode, number>> = {
    'invalid-request': 400,
    'unauthorized': 401,
    'forbidden': 403,
    'too-many': 429,
    'cancelled': 409,
    // 410, not 408: proxies retry a 408 (Request Timeout), which would re-park a request the user let expire.
    'expired': 410,
    'aborted': 409,
    'used-or-expired': 410,
    'internal': 500,
};

/** Fixed, value-free messages (never interpolate user input or values into errors). */
export const QAAP_SECRET_ERROR_MESSAGES: Readonly<Record<QaapSecretErrorCode, string>> = {
    'invalid-request': 'Invalid secret request.',
    'unauthorized': 'Invalid or expired secret token.',
    'forbidden': 'This task cannot request or use secrets.',
    'too-many': 'Too many secret requests are already waiting for the user.',
    'cancelled': 'The user cancelled the secret request.',
    'expired': 'The secret request expired before the user answered.',
    'aborted': 'The secret request ended because the turn stopped.',
    'used-or-expired': 'A secret ref was already used, expired, or belongs to another task. Request it again with request_secret.',
    'internal': 'The secret request failed.',
};

/** Body of `POST /consume`. */
export interface QaapSecretConsumeInput {
    readonly refs: readonly string[];
}

/** Values by ref. All-or-nothing: one bad ref fails the whole call and consumes nothing. */
export interface QaapSecretConsumeResult {
    readonly values: Readonly<Record<string, string>>;
}

/** Card metadata the user sees (never values). */
export interface QaapSecretCardDTO {
    readonly label: string;
    readonly reason: string;
    readonly fields: readonly QaapSecretFieldSpec[];
    readonly expiresAt: number;
    /**
     * Set when a delegated helper (child agent) asks: the title of its conversation. The card is then listed with the
     * child's conversation id AND `parentConversationId` on the approval, so it shows in the parent's transcript.
     */
    readonly requesterTitle?: string;
    /** Set with `requesterTitle`: the helper's agent id, when known (for framing only). */
    readonly requesterAgent?: string;
    /** Set with `requesterTitle`: the helper's worktree branch, when known (for framing only). */
    readonly requesterBranch?: string;
    /**
     * True when a delegated helper asked, even when its title sanitized to nothing (so there is no `requesterTitle`): the
     * card is then framed as a helper's without naming it.
     */
    readonly fromHelper?: boolean;
    /** True when the request came from the `qaaq-secret` CLI rather than the MCP tool (shown as a command badge). */
    readonly viaCommand?: true;
}

/** Body of the user submit: one value per field name. */
export interface QaapSecretSubmitInput {
    readonly values: Readonly<Record<string, string>>;
}

/** The usage hint returned to the agent with the refs. */
export const QAAP_SECRET_USAGE_HINT = [
    'Each ref works ONCE, only through `qaaq-secret exec` in your shell. Never print, echo, log or write the value to a file yourself.',
    'stdin (preferred, e.g. sudo): qaaq-secret exec --stdin REF -- sudo -S -p \'\' <cmd>.',
    'file: qaaq-secret exec --file NAME=REF -- sh -c \'tool --password-file "$NAME"\' (0400 file, deleted when the command exits).',
    'env (last resort, inherited by subprocesses): qaaq-secret exec --env NAME=REF -- sh -c \'curl -H "Authorization: Bearer $NAME" ...\'.',
    'Several refs can go in one exec. If it fails with "already used", call request_secret again.',
].join(' ');

/** Parses and normalizes the MCP tool arguments; never echoes input in the error. */
export function parseQaapSecretRequest(body: unknown): { ok: true; value: QaapSecretRequestSpec } | { ok: false; error: string } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, error: 'The request must be an object.' };
    }
    const input = body as Record<string, unknown>;
    const text = (value: unknown, max: number): string | undefined =>
        typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : undefined;
    const label = text(input.label, QAAP_SECRET_LABEL_MAX);
    if (!label) {
        return { ok: false, error: `label is required (single line, at most ${QAAP_SECRET_LABEL_MAX} characters).` };
    }
    const reason = text(input.reason, QAAP_SECRET_REASON_MAX);
    if (!reason) {
        return { ok: false, error: `reason is required (single line, at most ${QAAP_SECRET_REASON_MAX} characters).` };
    }
    let placeholder: string | undefined;
    if (input.placeholder !== undefined) {
        placeholder = text(input.placeholder, QAAP_SECRET_PLACEHOLDER_MAX);
        if (!placeholder) {
            return { ok: false, error: `placeholder must be a single line of at most ${QAAP_SECRET_PLACEHOLDER_MAX} characters.` };
        }
    }
    let timeoutSec = QAAP_SECRET_DEFAULT_TIMEOUT_SEC;
    if (input.timeoutSec !== undefined) {
        if (typeof input.timeoutSec !== 'number' || !Number.isFinite(input.timeoutSec)) {
            return { ok: false, error: 'timeoutSec must be a number.' };
        }
        timeoutSec = Math.min(QAAP_SECRET_MAX_TIMEOUT_SEC, Math.max(QAAP_SECRET_MIN_TIMEOUT_SEC, Math.round(input.timeoutSec)));
    }
    const allowed = new Set(['label', 'reason', 'placeholder', 'fields', 'timeoutSec']);
    if (Object.keys(input).some(key => !allowed.has(key))) {
        return { ok: false, error: 'Unknown argument. Allowed: label, reason, placeholder, fields, timeoutSec.' };
    }
    if (input.fields === undefined) {
        return { ok: true, value: { label, reason, timeoutSec, single: true, fields: [{ name: 'value', label, secret: true, ...(placeholder ? { placeholder } : {}) }] } };
    }
    if (!Array.isArray(input.fields) || input.fields.length < 1 || input.fields.length > QAAP_SECRET_MAX_FIELDS) {
        return { ok: false, error: `fields must list 1 to ${QAAP_SECRET_MAX_FIELDS} fields.` };
    }
    const fields: QaapSecretNormalizedField[] = [];
    const names = new Set<string>();
    for (const raw of input.fields as unknown[]) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { ok: false, error: 'Each field must be an object.' };
        }
        const field = raw as Record<string, unknown>;
        if (Object.keys(field).some(key => !['name', 'label', 'placeholder', 'secret'].includes(key))) {
            return { ok: false, error: 'Unknown field property. Allowed: name, label, placeholder, secret.' };
        }
        const name = typeof field.name === 'string' && QAAP_SECRET_FIELD_NAME_PATTERN.test(field.name) ? field.name : undefined;
        if (!name || names.has(name)) {
            return { ok: false, error: 'Each field needs a unique name matching ^[a-z][a-z0-9_]{0,31}$.' };
        }
        names.add(name);
        const fieldLabel = text(field.label, QAAP_SECRET_LABEL_MAX);
        if (!fieldLabel) {
            return { ok: false, error: `Each field needs a single-line label of at most ${QAAP_SECRET_LABEL_MAX} characters.` };
        }
        let fieldPlaceholder: string | undefined;
        if (field.placeholder !== undefined) {
            fieldPlaceholder = text(field.placeholder, QAAP_SECRET_PLACEHOLDER_MAX);
            if (!fieldPlaceholder) {
                return { ok: false, error: `A field placeholder must be a single line of at most ${QAAP_SECRET_PLACEHOLDER_MAX} characters.` };
            }
        }
        if (field.secret !== undefined && typeof field.secret !== 'boolean') {
            return { ok: false, error: 'A field\'s secret must be a boolean.' };
        }
        fields.push({ name, label: fieldLabel, secret: field.secret !== false, ...(fieldPlaceholder ? { placeholder: fieldPlaceholder } : {}) });
    }
    return { ok: true, value: { label, reason, timeoutSec, single: false, fields } };
}

/**
 * Validates submitted values against the request's fields: every field present, a string, non-empty, single line
 * (no CR/LF/NUL) and at most {@link QAAP_SECRET_MAX_VALUE_BYTES} UTF-8 bytes; no extra keys. Never echoes a value.
 */
export function validateQaapSecretValues(fields: readonly { readonly name: string }[], body: unknown): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
    const values = body && typeof body === 'object' && !Array.isArray(body) ? (body as { values?: unknown }).values : undefined;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
        return { ok: false, error: 'values must be an object.' };
    }
    const record = values as Record<string, unknown>;
    const names = new Set(fields.map(field => field.name));
    if (Object.keys(record).some(key => !names.has(key))) {
        return { ok: false, error: 'Unknown field.' };
    }
    const out: Record<string, string> = {};
    for (const field of fields) {
        const value = record[field.name];
        if (typeof value !== 'string' || value.length === 0) {
            return { ok: false, error: 'Every field needs a value.' };
        }
        if (/[\r\n\u0000]/.test(value)) {
            return { ok: false, error: 'Values must be a single line.' };
        }
        if (new TextEncoder().encode(value).length > QAAP_SECRET_MAX_VALUE_BYTES) {
            return { ok: false, error: `A value is longer than ${QAAP_SECRET_MAX_VALUE_BYTES} bytes.` };
        }
        out[field.name] = value;
    }
    return { ok: true, values: out };
}

const SECRET_SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/**
 * Whether a harness tool call is `request_secret` of the task's own Qaaq MCP server (`serverName`). Such a call needs
 * no separate approval card: it only shows the user the secret card, which is itself the user's decision.
 */
export function isQaapAgentSecretToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    const name = toolName?.trim() ?? '';
    if (!serverName || !SECRET_SERVER_NAME_PATTERN.test(serverName)) {
        return false;
    }
    return [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`]
        .some(prefix => name === `${prefix}${QAAP_AGENT_SECRET_TOOL}`);
}
