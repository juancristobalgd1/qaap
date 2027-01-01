// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash } from 'crypto';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapHandoffMessageDocument } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    type QaapRemoteLiveQueuedMessage,
    QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES,
    QAAP_REMOTE_LIVE_TEXT_IN_BYTES,
    QAAP_REMOTE_LIVE_TEXT_OUT_BYTES,
    QAAP_REMOTE_LIVE_TOOL_IN_BYTES,
    QAAP_REMOTE_LIVE_TOOL_OUT_BYTES,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapAgentMessage, QaapPendingUserMessage } from '../common/qaap-agent-conversation';
import { redactQaapSecrets } from '../common/qaap-secret-redaction';

/**
 * What a computer sends of one message to the cloud's live view (`doc/qaap-remote-live-control` §1.3): a fixed field list,
 * trimmed and redacted text, and a stable revision. Pure: no store, no transport.
 */

/** Limits of one text: bytes read from the start, then bytes kept after redaction. */
export interface QaapRemoteLiveTextLimit {
    readonly inBytes: number;
    readonly outBytes: number;
}

/** The fields of a message that leave the computer. `contextPreamble`, `taskId` and `attachments` never do. */
const LIVE_MESSAGE_FIELDS: readonly string[] = [
    'id', 'role', 'content', 'createdAt', 'clientMessageId', 'traceEvents', 'segments', 'turnVerdict', 'runUserMessageId',
    'runFinishedAt', 'error', 'turnAgentId', 'turnAgentModel', 'executionLocation', 'batchedFromMessageIds', 'batchedFromClientMessageIds',
];

const TOOL_LIMIT: QaapRemoteLiveTextLimit = { inBytes: QAAP_REMOTE_LIVE_TOOL_IN_BYTES, outBytes: QAAP_REMOTE_LIVE_TOOL_OUT_BYTES };
const TEXT_LIMIT: QaapRemoteLiveTextLimit = { inBytes: QAAP_REMOTE_LIVE_TEXT_IN_BYTES, outBytes: QAAP_REMOTE_LIVE_TEXT_OUT_BYTES };

/** Per trace event type: the text fields that are trimmed (every other string is only redacted). */
const TRACE_EVENT_LIMITS: Readonly<Record<string, Readonly<Record<string, QaapRemoteLiveTextLimit>>>> = {
    thought: { content: TOOL_LIMIT },
    tool_call: { args: TOOL_LIMIT, result: TOOL_LIMIT },
    assistant_text: { content: TEXT_LIMIT },
    error: { message: TOOL_LIMIT },
};

/** Per segment type, the same rule as {@link TRACE_EVENT_LIMITS}. */
const SEGMENT_LIMITS: Readonly<Record<string, Readonly<Record<string, QaapRemoteLiveTextLimit>>>> = {
    text: { content: TEXT_LIMIT },
    thinking: { content: TOOL_LIMIT },
    tool: { args: TOOL_LIMIT, result: TOOL_LIMIT },
};

/** Identifiers and closed vocabularies: never changed by redaction. */
const UNREDACTED_KEYS: ReadonlySet<string> = new Set([
    'id', 'type', 'status', 'role', 'toolUseId', 'parentId', 'parentToolUseId', 'clientMessageId', 'runUserMessageId', 'turnAgentId', 'executionLocation',
    'batchedFromMessageIds', 'batchedFromClientMessageIds',
]);

/** Name segments (split on `_`) that make an `UPPER_NAME=value` line a secret. */
const SECRET_NAME_SEGMENTS: ReadonlySet<string> = new Set([
    'KEY', 'KEYS', 'APIKEY', 'TOKEN', 'TOKENS', 'SECRET', 'SECRETS', 'PASSWORD', 'PASSWORDS', 'PASSWD', 'PASS', 'CREDENTIAL', 'CREDENTIALS',
]);

/** Vendor prefixes whose variables hold credentials whatever their suffix. */
const SECRET_NAME_PREFIXES: readonly string[] = [
    'STRIPE_', 'OPENAI_', 'AWS_', 'ANTHROPIC_', 'GITHUB_', 'GH_', 'SLACK_', 'AZURE_', 'GOOGLE_', 'SUPABASE_', 'TWILIO_', 'SENDGRID_', 'NPM_', 'CLOUDFLARE_',
];

/**
 * `NAME=value` at the start of a line, optionally after `export`, a diff sign, a file name and a line number (what reading or
 * searching a `.env` file prints). Only upper-case names: ordinary code such as `token=load()` is not an environment line and is
 * left alone.
 */
const ENV_LINE = /^([+-]?(?:[^\s:=]{1,200}:)?(?:[ \t]*\d+[\t\u2192:|-])?[ \t]*(?:export[ \t]+)?)([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)=("[^"\n]*"|'[^'\n]*'|[^\s"'=]\S*)/gm;
/** The same inside JSON (the arguments of a tool that writes a `.env` file): lines are separated by an escaped `\n`. */
const ESCAPED_ENV_LINE = /((?:\\n|")[ \t]*(?:export[ \t]+)?)([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)=(\\"(?:(?!\\")[^\n])*\\"|(?:(?!\\[nr"])[^\s"])+)/g;
/** A private key whose END line is missing (a cut can remove it): redacted to the end of the text. */
const UNFINISHED_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/;
const REDACTED = '[REDACTED]';

function isSecretEnvName(name: string): boolean {
    return name.split('_').some(segment => SECRET_NAME_SEGMENTS.has(segment))
        || SECRET_NAME_PREFIXES.some(prefix => name.startsWith(prefix));
}

/**
 * Redacts one text before it leaves the computer: the known credential shapes, a private key with no END line, and the values of
 * `NAME=value` lines whose name looks secret. Everything else is kept as it is.
 */
export function redactQaapRemoteLiveText(text: string): string {
    const known = redactQaapSecrets(text).replace(UNFINISHED_PRIVATE_KEY, REDACTED);
    const redactLine = (line: string, prefix: string, name: string): string => isSecretEnvName(name) ? `${prefix}${name}=${REDACTED}` : line;
    return known.replace(ENV_LINE, redactLine).replace(ESCAPED_ENV_LINE, redactLine);
}

/** The first `maxBytes` of a buffer as text, without a multi-byte character cut in half. */
function utf8Prefix(buffer: Buffer, maxBytes: number): string {
    return buffer.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '');
}

/**
 * Trims one text: the first `inBytes` are read and redacted, then cut to `outBytes`. A cut is marked at the end, so the reader knows
 * the full text is on the computer.
 */
export function limitQaapRemoteLiveText(text: string, limit: QaapRemoteLiveTextLimit): string {
    let cut = false;
    let kept = text;
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > limit.inBytes) {
        kept = utf8Prefix(bytes, limit.inBytes);
        cut = true;
    }
    let redacted = redactQaapRemoteLiveText(kept);
    const out = Buffer.from(redacted, 'utf8');
    if (out.length > limit.outBytes) {
        redacted = utf8Prefix(out, limit.outBytes);
        cut = true;
    }
    if (!cut) {
        return redacted;
    }
    return `${redacted}\n${nls.localize('theia/qaap/remoteLive/cut', '[… cut; the full text is on your computer]')}`;
}

/** Redacts every string of a value (identifiers excepted), recursively. Used for fields without a size rule. */
function redactDeep(value: unknown, key?: string): unknown {
    if (typeof value === 'string') {
        return key !== undefined && UNREDACTED_KEYS.has(key) ? value : redactQaapRemoteLiveText(value);
    }
    if (Array.isArray(value)) {
        // A list of identifiers is as fixed as one identifier.
        return value.map(item => redactDeep(item, typeof item === 'string' ? key : undefined));
    }
    if (value && typeof value === 'object') {
        const copy: Record<string, unknown> = {};
        for (const [name, item] of Object.entries(value)) {
            copy[name] = redactDeep(item, name);
        }
        return copy;
    }
    return value;
}

/** Copies a record: the text fields named by `limits` are trimmed, every other value is redacted. */
function limitRecord(record: Record<string, unknown>, limits: Readonly<Record<string, QaapRemoteLiveTextLimit>> | undefined): Record<string, unknown> {
    const copy: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(record)) {
        const limit = limits?.[name];
        copy[name] = limit && typeof value === 'string' ? limitQaapRemoteLiveText(value, limit) : redactDeep(value, name);
    }
    return copy;
}

function limitListItems(value: unknown, limitsByType: Readonly<Record<string, Readonly<Record<string, QaapRemoteLiveTextLimit>>>>): unknown[] {
    return (value as unknown[]).map(item => {
        if (!item || typeof item !== 'object') {
            return redactDeep(item);
        }
        const record = item as Record<string, unknown>;
        const type = typeof record.type === 'string' ? record.type : undefined;
        return limitRecord(record, type !== undefined ? limitsByType[type] : undefined);
    });
}

function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Bytes contributed by one item inside a JSON array, including JSON's null encoding for undefined array entries. */
function jsonArrayItemBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify([value]), 'utf8') - 2;
}

/** True for a trace event or segment that is a tool call (its `result` is what gets emptied first). */
function isToolItem(item: Record<string, unknown>): boolean {
    return item.type === 'tool_call' || item.type === 'tool';
}

/**
 * A message over {@link QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES}: the results of the oldest tools are emptied, one by one, until it fits.
 * If the arguments of every tool are not enough either, the oldest events are dropped. The document is changed in place.
 */
function shrinkToLimit(document: Record<string, unknown>): void {
    const lists = (): Array<Record<string, unknown>[]> => [document.traceEvents, document.segments]
        .filter((list): list is Record<string, unknown>[] => Array.isArray(list));
    let total = jsonBytes(document);
    for (const field of ['result', 'args'] as const) {
        for (const list of lists()) {
            for (const item of list) {
                if (total <= QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES) {
                    return;
                }
                if (isToolItem(item) && typeof item[field] === 'string' && item[field] !== '') {
                    total -= jsonBytes(item[field]) - jsonBytes('');
                    item[field] = '';
                }
            }
        }
    }
    for (const field of ['traceEvents', 'segments'] as const) {
        const list = document[field];
        if (!Array.isArray(list)) {
            continue;
        }
        let dropCount = 0;
        while (total > QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES && dropCount < list.length) {
            // Removing the first item also removes the following comma when another item remains.
            total -= jsonArrayItemBytes(list[dropCount]) + (list.length - dropCount > 1 ? 1 : 0);
            dropCount++;
        }
        if (dropCount > 0) {
            document[field] = list.slice(dropCount);
        }
    }
}

/**
 * The document a computer sends for one message: only the fields of {@link LIVE_MESSAGE_FIELDS}, trimmed and redacted.
 * Pure: the same message always gives the same document, so its revision is stable.
 */
export function toQaapRemoteLiveMessage(message: QaapAgentMessage): QaapHandoffMessageDocument {
    const source = message as unknown as Record<string, unknown>;
    const document: Record<string, unknown> = {};
    for (const field of LIVE_MESSAGE_FIELDS) {
        const value = source[field];
        if (value === undefined) {
            continue;
        }
        if (field === 'content' && typeof value === 'string') {
            document[field] = limitQaapRemoteLiveText(value, TEXT_LIMIT);
        } else if (field === 'error' && typeof value === 'string') {
            document[field] = limitQaapRemoteLiveText(value, TOOL_LIMIT);
        } else if (field === 'traceEvents' && Array.isArray(value)) {
            document[field] = limitListItems(value, TRACE_EVENT_LIMITS);
        } else if (field === 'segments' && Array.isArray(value)) {
            document[field] = limitListItems(value, SEGMENT_LIMITS);
        } else {
            document[field] = redactDeep(value, field);
        }
    }
    shrinkToLimit(document);
    return document as unknown as QaapHandoffMessageDocument;
}

/** A queued message as it leaves the computer: its text only (no attachment, plugin or model), trimmed and redacted like a sent one. */
export function toQaapRemoteLiveQueuedMessage(message: QaapPendingUserMessage): QaapRemoteLiveQueuedMessage {
    return {
        id: message.id,
        ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
        content: limitQaapRemoteLiveText(message.content, TEXT_LIMIT),
        createdAt: message.createdAt,
    };
}

/** The revision of a document: the first 8 hex digits of the SHA-256 of its JSON. */
export function qaapRemoteLiveRevision(document: QaapHandoffMessageDocument): string {
    return createHash('sha256').update(JSON.stringify(document), 'utf8').digest('hex').slice(0, 8);
}

/** A message's document with its revision. */
export interface QaapRemoteLiveDocument {
    readonly document: QaapHandoffMessageDocument;
    readonly revision: string;
}

const documents = new WeakMap<QaapAgentMessage, QaapRemoteLiveDocument>();

/**
 * {@link toQaapRemoteLiveMessage} and its revision, cached per message object: the store replaces a message object when it
 * changes, so an unchanged message is never converted and hashed again at each push.
 */
export function qaapRemoteLiveDocumentOf(message: QaapAgentMessage): QaapRemoteLiveDocument {
    let entry = documents.get(message);
    if (!entry) {
        const document = toQaapRemoteLiveMessage(message);
        entry = { document, revision: qaapRemoteLiveRevision(document) };
        documents.set(message, entry);
    }
    return entry;
}
