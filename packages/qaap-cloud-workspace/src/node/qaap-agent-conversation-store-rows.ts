// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Row-per-conversation persistence (`agent-conversations.v2`): one SQLite row per conversation
// (`conv:<id>`), active-turn sidecar deltas (`delta:<id>`) for streaming turns, plus
// `meta:worktreeOrdinalHighWater` and `meta:legacyObserved`.
// Legacy `agent-conversations` is read only on first import or rollback, never written here.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { crc32 } from 'node:zlib';
import type { QaapSqliteRawEntry, QaapSqliteRowStamp, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentConversation, QaapAgentMessage } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import type { QaapPersistWriteStats } from './qaap-agent-conversation-persist-policy';
import { forEachLegacyAggregateElement } from './qaap-conversation-legacy-aggregate';
import { QAAP_WORKTREE_ORDINAL_HIGH_WATER_KEY, parseQaapWorktreeOrdinalHighWater } from './qaap-worktree-ordinal-allocator';

export const QAAP_CONVERSATION_LEGACY_NAMESPACE = 'agent-conversations';
export const QAAP_CONVERSATION_ROWS_NAMESPACE = 'agent-conversations.v2';
export const QAAP_CONVERSATION_HIGH_WATER_ROW_KEY = `meta:${QAAP_WORKTREE_ORDINAL_HIGH_WATER_KEY}`;
export const QAAP_CONVERSATION_LEGACY_OBSERVED_ROW_KEY = 'meta:legacyObserved';
export const QAAP_CONVERSATION_FULL_SWEEP_MS = 10 * 60 * 1000;
export const QAAP_CONVERSATION_SWEEP_MAX_CHARS = 64 * 1024 * 1024;
export const QAAP_CONVERSATION_ROW_BATCH_CHARS = 8 * 1024 * 1024;
export const QAAP_CONVERSATION_READ_CHECK_MAX_CHARS = 16 * 1024 * 1024;
export const QAAP_CONVERSATION_STOP_BUDGET_MS = 3000;

const MIGRATION_FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const LOAD_PAGE_ROWS = 100;
const LEGACY_CONVERSATIONS_KEY = 'conversations';
const CONVERSATION_ROW_PREFIX = 'conv:';
export const QAAP_CONVERSATION_DELTA_ROW_PREFIX = 'delta:';
export const QAAP_CONVERSATION_DELTA_VERSION = 2;
export const QAAP_CONVERSATION_DELTA_MAX_CHANGED_MESSAGES = 4;

/**
 * Conversation header fields allowed to change on the `delta:<id>` streaming fast path.
 * Any change outside this set (e.g. `title`, `checkpoints`, `linkedPullRequest`, `goalLoop`,
 * `pendingUserMessages`, `contextCompaction`, or `status` leaving `'streaming'`) triggers immediate
 * atomic compaction into `conv:<id>` + deletion of `delta:<id>`.
 */
const VOLATILE_STREAMING_HEADER_FIELDS: ReadonlySet<string> = new Set([
    'status',
    'updatedAt',
    'contextWindowSize',
    'contextUsageEstimated',
    'providerRetry',
    'turnPhase',
    'totalMessageCount',
]);

export interface QaapConversationDeltaUpdatedMessage {
    readonly index: number;
    readonly message: QaapAgentMessage;
}

export interface QaapConversationDeltaPayload {
    readonly version: typeof QAAP_CONVERSATION_DELTA_VERSION;
    readonly id: string;
    readonly baseMessageCount: number;
    /** `hashConversationRow` of the `conv:<id>` JSON the delta was computed from; a delta folds only onto that exact row. */
    readonly baseHash: string;
    readonly header?: Readonly<Record<string, unknown>>;
    readonly unsetHeaderFields?: readonly string[];
    readonly updatedMessages?: readonly QaapConversationDeltaUpdatedMessage[];
    readonly appendedMessages?: readonly QaapAgentMessage[];
}

interface QaapBuiltConversationDelta {
    readonly isEmpty: boolean;
    readonly payload: QaapConversationDeltaPayload;
}

interface QaapActiveConversationDeltaState {
    /** Hot base matching `conv:<id>` on disk, or `undefined` when loaded from a crash delta awaiting compaction. */
    readonly base: QaapAgentConversation | undefined;
    /** Fingerprint of the row `base` was written as; recorded with `base` and never set without it. */
    readonly baseHash: string | undefined;
    /** Fingerprint of the last `delta:<id>` JSON written to disk (`undefined` for crash-loaded deltas). */
    readonly deltaHash: string | undefined;
}

/**
 * Per-store tracking of conversations that currently have a live `delta:<id>` row in SQLite.
 * Only actively streaming conversations (or crash-recovered rows awaiting post-restore compaction)
 * appear here; entries are deleted on compaction, settle, delete, or clean shutdown.
 */
const activeConversationDeltasByStore = new WeakMap<QaapAgentConversationStoreContext, Map<string, QaapActiveConversationDeltaState>>();

function getActiveConversationDeltas(ctx: QaapAgentConversationStoreContext): Map<string, QaapActiveConversationDeltaState> {
    let map = activeConversationDeltasByStore.get(ctx);
    if (!map) {
        map = new Map();
        activeConversationDeltasByStore.set(ctx, map);
    }
    return map;
}

/** Records that `id` had a `delta:<id>` sidecar folded on startup so the next persist compacts and deletes it. */
export function markLoadedConversationDelta(ctx: QaapAgentConversationStoreContext, id: string): void {
    getActiveConversationDeltas(ctx).set(id, { base: undefined, baseHash: undefined, deltaHash: undefined });
}

/** Whether `id` currently has an active `delta:<id>` sidecar row tracked for this store. */
export function hasActiveConversationDelta(ctx: QaapAgentConversationStoreContext, id: string): boolean {
    return getActiveConversationDeltas(ctx).has(id);
}

/** Number of active `delta:<id>` sidecars currently tracked for this store. */
export function activeConversationDeltaCount(ctx: QaapAgentConversationStoreContext): number {
    return getActiveConversationDeltas(ctx).size;
}

export class QaapConversationMigrationError extends Error { }

export interface QaapConversationLegacySyncOptions {
    readonly freeBytes?: () => number;
    readonly onConversation?: (index: number) => void;
    readonly chunkChars?: number;
}

export interface QaapConversationLegacySyncResult {
    readonly kind: 'none' | 'imported' | 'merged';
    readonly conversations: number;
    readonly written: number;
    readonly durationMs: number;
    readonly walTruncated?: boolean;
}

export interface QaapLoadedConversationRow {
    readonly conversation: QaapAgentConversation;
    readonly hash: string;
    /** True when a `delta:<id>` sidecar was folded onto `conv:<id>` during load (requires compaction). */
    readonly hadDelta?: boolean;
}

interface QaapConversationLegacyObservation extends QaapSqliteRowStamp {
    readonly hashes: Readonly<Record<string, string>>;
}

interface QaapSerializedRowEntry {
    readonly id: string;
    readonly conversation: QaapAgentConversation;
    readonly hash: string;
}

export function resolveQaapConversationSetting(raw: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(raw?.trim() ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function conversationRowKey(id: string): string {
    return `${CONVERSATION_ROW_PREFIX}${id}`;
}

export function conversationDeltaRowKey(id: string): string {
    return `${QAAP_CONVERSATION_DELTA_ROW_PREFIX}${id}`;
}

/**
 * Computes a compact active-turn sidecar delta from `base` (the snapshot persisted in `conv:<id>`)
 * to `next`, or returns `undefined` when a full atomic compaction into `conv:<id>` is required
 * (including when the persisted hash of `base` is unknown).
 */
export function buildConversationDelta(
    base: QaapAgentConversation,
    next: QaapAgentConversation,
    baseHash: string | undefined,
): QaapBuiltConversationDelta | undefined {
    if (baseHash === undefined || next.status !== 'streaming' || next.id !== base.id) {
        return undefined;
    }
    if (!Array.isArray(base.messages) || !Array.isArray(next.messages)) {
        return undefined;
    }
    const baseLen = base.messages.length;
    const nextLen = next.messages.length;
    if (nextLen < baseLen) {
        return undefined;
    }
    const appendedCount = nextLen - baseLen;
    if (appendedCount > QAAP_CONVERSATION_DELTA_MAX_CHANGED_MESSAGES) {
        return undefined;
    }
    const baseRecord = base as unknown as Record<string, unknown>;
    const nextRecord = next as unknown as Record<string, unknown>;
    const header: Record<string, unknown> = {};
    const unsetHeaderFields: string[] = [];
    let hasHeaderChange = false;
    for (const key of Object.keys(nextRecord)) {
        if (key === 'messages') {
            continue;
        }
        const nextVal = nextRecord[key];
        const baseVal = baseRecord[key];
        if (nextVal === baseVal) {
            continue;
        }
        if (!VOLATILE_STREAMING_HEADER_FIELDS.has(key)) {
            return undefined;
        }
        hasHeaderChange = true;
        if (nextVal === undefined) {
            unsetHeaderFields.push(key);
        } else {
            header[key] = nextVal;
        }
    }
    for (const key of Object.keys(baseRecord)) {
        if (key === 'messages') {
            continue;
        }
        if (baseRecord[key] === undefined) {
            continue;
        }
        if (!(key in nextRecord) || nextRecord[key] === undefined) {
            if (!VOLATILE_STREAMING_HEADER_FIELDS.has(key)) {
                return undefined;
            }
            if (!unsetHeaderFields.includes(key)) {
                hasHeaderChange = true;
                unsetHeaderFields.push(key);
            }
        }
    }
    const updatedMessages: QaapConversationDeltaUpdatedMessage[] = [];
    const maxUpdates = QAAP_CONVERSATION_DELTA_MAX_CHANGED_MESSAGES - appendedCount;
    for (let i = 0; i < baseLen; i++) {
        const nextMsg = next.messages[i];
        const baseMsg = base.messages[i];
        if (nextMsg === baseMsg) {
            continue;
        }
        if (!nextMsg || !baseMsg || nextMsg.id !== baseMsg.id) {
            return undefined;
        }
        if (updatedMessages.length >= maxUpdates) {
            return undefined;
        }
        updatedMessages.push({ index: i, message: nextMsg });
    }
    const appendedMessages = appendedCount > 0 ? next.messages.slice(baseLen) : [];
    const isEmpty = !hasHeaderChange && updatedMessages.length === 0 && appendedMessages.length === 0;
    const payload: QaapConversationDeltaPayload = {
        version: QAAP_CONVERSATION_DELTA_VERSION,
        id: next.id,
        baseMessageCount: baseLen,
        baseHash,
        ...(Object.keys(header).length > 0 ? { header } : {}),
        ...(unsetHeaderFields.length > 0 ? { unsetHeaderFields } : {}),
        ...(updatedMessages.length > 0 ? { updatedMessages } : {}),
        ...(appendedMessages.length > 0 ? { appendedMessages } : {}),
    };
    return { isEmpty, payload };
}

/**
 * Deterministically folds a parsed `delta:<id>` payload onto its base `conv:<id>` conversation.
 * Returns `undefined` when the payload is malformed, was computed from another row than `baseHash`
 * (the `conv:<id>` JSON that `base` was parsed from), or is incompatible with `base`.
 */
export function applyConversationDelta(
    base: QaapAgentConversation,
    payload: unknown,
    baseHash: string,
): QaapAgentConversation | undefined {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return undefined;
    }
    const delta = payload as Partial<QaapConversationDeltaPayload>;
    if (delta.version !== QAAP_CONVERSATION_DELTA_VERSION || delta.id !== base.id || delta.baseHash !== baseHash) {
        return undefined;
    }
    if (!Array.isArray(base.messages) || delta.baseMessageCount !== base.messages.length) {
        return undefined;
    }
    if (delta.header !== undefined && (!delta.header || typeof delta.header !== 'object' || Array.isArray(delta.header))) {
        return undefined;
    }
    if (delta.unsetHeaderFields !== undefined && !Array.isArray(delta.unsetHeaderFields)) {
        return undefined;
    }
    if (delta.updatedMessages !== undefined && !Array.isArray(delta.updatedMessages)) {
        return undefined;
    }
    if (delta.appendedMessages !== undefined && !Array.isArray(delta.appendedMessages)) {
        return undefined;
    }
    if (delta.header) {
        for (const key of Object.keys(delta.header)) {
            if (!VOLATILE_STREAMING_HEADER_FIELDS.has(key)) {
                return undefined;
            }
        }
    }
    if (delta.unsetHeaderFields) {
        for (const key of delta.unsetHeaderFields) {
            if (typeof key !== 'string' || !VOLATILE_STREAMING_HEADER_FIELDS.has(key)) {
                return undefined;
            }
        }
    }
    const messages = [...base.messages];
    if (delta.updatedMessages) {
        for (const entry of delta.updatedMessages) {
            if (!entry || typeof entry !== 'object'
                || !Number.isInteger(entry.index)
                || entry.index < 0
                || entry.index >= base.messages.length
                || !entry.message
                || typeof entry.message !== 'object'
                || typeof entry.message.id !== 'string'
                || base.messages[entry.index]?.id !== entry.message.id) {
                return undefined;
            }
            messages[entry.index] = entry.message;
        }
    }
    if (delta.appendedMessages) {
        for (const msg of delta.appendedMessages) {
            if (!msg || typeof msg !== 'object' || typeof msg.id !== 'string') {
                return undefined;
            }
            messages.push(msg);
        }
    }
    const merged: Record<string, unknown> = { ...base, messages };
    if (delta.header) {
        for (const [key, value] of Object.entries(delta.header)) {
            merged[key] = value;
        }
    }
    if (delta.unsetHeaderFields) {
        for (const key of delta.unsetHeaderFields) {
            delete merged[key];
        }
    }
    return merged as unknown as QaapAgentConversation;
}

function tryFoldRawConversationDelta(
    base: QaapAgentConversation,
    deltaRaw: string,
    id: string,
    baseHash: string,
): QaapAgentConversation | undefined {
    try {
        const parsed = JSON.parse(deltaRaw) as unknown;
        const folded = applyConversationDelta(base, parsed, baseHash);
        if (!folded) {
            console.warn(`[qaap-conversation-store] ignoring incompatible delta sidecar for conversation ${id}`);
        }
        return folded;
    } catch (error) {
        console.warn(`[qaap-conversation-store] ignoring corrupt delta sidecar for conversation ${id}:`, error);
        return undefined;
    }
}

/** A v2 conversation row as read from disk, with its `delta:<id>` sidecar folded in when it applies. */
export interface QaapConversationRowState {
    readonly conversation: QaapAgentConversation;
    /** `hashConversationRow` of the `conv:<id>` JSON on disk (the base hash of any delta). */
    readonly hash: string;
    /** True when a `delta:<id>` row exists, whether it folded or was ignored as stale. */
    readonly deltaRowFound: boolean;
}

/** Reads a single v2 conversation row by id and folds its `delta:<id>` sidecar only when it was computed from this row. */
export function readConversationRowState(rows: QaapSqliteStore, id: string): QaapConversationRowState | undefined {
    const raw = rows.getRaw(conversationRowKey(id));
    if (raw === undefined) {
        return undefined;
    }
    const base = JSON.parse(raw) as QaapAgentConversation;
    const hash = hashConversationRow(raw);
    const deltaRaw = rows.getRaw(conversationDeltaRowKey(id));
    if (deltaRaw === undefined) {
        return { conversation: base, hash, deltaRowFound: false };
    }
    return { conversation: tryFoldRawConversationDelta(base, deltaRaw, id, hash) ?? base, hash, deltaRowFound: true };
}

/** Reads a single v2 conversation row by id, folding any uncompacted `delta:<id>` sidecar safely. */
export function loadConversationRow(rows: QaapSqliteStore, id: string): QaapAgentConversation | undefined {
    return readConversationRowState(rows, id)?.conversation;
}

/**
 * Fast lossless in-memory change-detection fingerprint over UTF-16LE code units (exact length +
 * two disjoint hardware-accelerated CRC32 halves = 64-bit collision resistance, never splitting
 * UTF-16 surrogate pairs or collapsing lone surrogates into U+FFFD).
 */
export function hashConversationRow(json: string): string {
    const buf = Buffer.from(json, 'utf16le');
    const mid = (buf.length >>> 1) & ~1;
    const h1 = crc32(buf.subarray(0, mid));
    const h2 = crc32(buf.subarray(mid));
    return `${json.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

/** Stable SHA-1 hash for `meta:legacyObserved.hashes` (persisted on disk across versions). */
function hashLegacyConversationRow(json: string): string {
    return createHash('sha1').update(json).digest('base64');
}

/**
 * Imports the legacy aggregate once or merges changes written by an earlier build (rollback).
 * Runs atomically in one SQLite transaction; the legacy row is never modified.
 */
export function syncConversationRowsWithLegacy(
    legacy: QaapSqliteStore,
    rows: QaapSqliteStore,
    options: QaapConversationLegacySyncOptions = {},
): QaapConversationLegacySyncResult {
    const startedAt = Date.now();
    const migration = rows.getMigration();
    const legacyStamp = legacy.getRowStamp(LEGACY_CONVERSATIONS_KEY);
    if (migration && (legacyStamp === undefined || isSameLegacyStamp(legacyStamp, rows.get<unknown>(QAAP_CONVERSATION_LEGACY_OBSERVED_ROW_KEY)))) {
        return { kind: 'none', conversations: 0, written: 0, durationMs: Date.now() - startedAt };
    }
    if (!migration && legacyStamp !== undefined) {
        assertRoomForConversationImport(rows, options);
    }
    let conversations = 0;
    let written = 0;
    rows.withTransaction(() => {
        const resurrectAfter = migration?.migratedAt;
        const knownHashes = readLegacyObservedHashes(rows.get<unknown>(QAAP_CONVERSATION_LEGACY_OBSERVED_ROW_KEY));
        const seenHashes: Record<string, string> = {};
        // Snapshot the pre-sync v2 row for any id modified in this pass so duplicate legacy entries
        // still apply last-entry-wins on the legacy side AND merge against the original v2 row.
        const preSyncV2 = new Map<string, string | undefined>();
        forEachLegacyAggregateElement(legacy, LEGACY_CONVERSATIONS_KEY, raw => {
            const incoming = parseLegacyConversation(raw);
            const hash = hashLegacyConversationRow(raw);
            seenHashes[incoming.id] = hash;
            const key = conversationRowKey(incoming.id);
            const hadPreSyncSnapshot = preSyncV2.has(incoming.id);
            const baseV2 = hadPreSyncSnapshot ? preSyncV2.get(incoming.id) : rows.getRaw(key);
            const unchanged = knownHashes?.get(incoming.id) === hash;
            const merged = unchanged
                ? undefined
                : mergeLegacyConversation(raw, incoming, baseV2, resurrectAfter, knownHashes);
            if (merged !== undefined) {
                if (!hadPreSyncSnapshot) {
                    preSyncV2.set(incoming.id, baseV2);
                }
                rows.applyRawBatch([[key, merged]], []);
                written++;
            } else if (hadPreSyncSnapshot) {
                // An earlier duplicate in this pass wrote `key`, but the authoritative final entry
                // requires no change against `baseV2`: restore the original pre-sync v2 state.
                if (baseV2 !== undefined) {
                    rows.applyRawBatch([[key, baseV2]], []);
                } else {
                    rows.applyRawBatch([], [key]);
                }
            }
            const index = conversations++;
            options.onConversation?.(index);
        }, options.chunkChars);
        const highWater = mergeHighWater(legacy.get<unknown>(QAAP_WORKTREE_ORDINAL_HIGH_WATER_KEY), rows.get<unknown>(QAAP_CONVERSATION_HIGH_WATER_ROW_KEY));
        if (highWater !== undefined) {
            rows.applyRawBatch([[QAAP_CONVERSATION_HIGH_WATER_ROW_KEY, JSON.stringify(highWater)]], []);
        }
        if (legacyStamp !== undefined) {
            const observed: QaapConversationLegacyObservation = { updatedAt: legacyStamp.updatedAt, bytes: legacyStamp.bytes, hashes: seenHashes };
            rows.applyRawBatch([[QAAP_CONVERSATION_LEGACY_OBSERVED_ROW_KEY, JSON.stringify(observed)]], []);
        }
        if (migration) {
            rows.touchMigration(Math.max(Date.now(), legacyStamp?.updatedAt ?? 0));
        } else {
            rows.recordMigration(QAAP_CONVERSATION_LEGACY_NAMESPACE);
        }
    });
    const walTruncated = written > 0 ? rows.checkpointAndTruncateWal() : undefined;
    return { kind: migration ? 'merged' : 'imported', conversations, written, durationMs: Date.now() - startedAt, walTruncated };
}

function isSameLegacyStamp(current: QaapSqliteRowStamp, recorded: unknown): boolean {
    const stamp = recorded as Partial<QaapSqliteRowStamp> | undefined;
    return stamp?.updatedAt === current.updatedAt && stamp?.bytes === current.bytes;
}

function assertRoomForConversationImport(rows: QaapSqliteStore, options: QaapConversationLegacySyncOptions): void {
    const required = rows.usedBytes() * 2 + MIGRATION_FREE_SPACE_MARGIN_BYTES;
    const free = options.freeBytes?.() ?? (() => {
        const stats = fs.statfsSync(path.dirname(rows.path));
        return Number(stats.bavail) * Number(stats.bsize);
    })();
    if (free < required) {
        throw new QaapConversationMigrationError(
            `Not enough free disk space to migrate the conversation store: ${Math.ceil(required / 1048576)} MiB needed, `
            + `${Math.floor(free / 1048576)} MiB free. Nothing was changed. Free up space and restart the backend.`,
        );
    }
}

function parseLegacyConversation(raw: string): QaapAgentConversation {
    const conversation = JSON.parse(raw) as QaapAgentConversation;
    if (typeof conversation?.id !== 'string' || conversation.id.length === 0) {
        throw new QaapConversationMigrationError('The legacy conversation row holds an entry without an id.');
    }
    return conversation;
}

function readLegacyObservedHashes(recorded: unknown): ReadonlyMap<string, string> | undefined {
    const hashes = (recorded as Partial<QaapConversationLegacyObservation> | undefined)?.hashes;
    if (!hashes || typeof hashes !== 'object') {
        return undefined;
    }
    return new Map(Object.entries(hashes).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function mergeLegacyConversation(
    raw: string,
    incoming: QaapAgentConversation,
    existingRaw: string | undefined,
    resurrectAfter: number | undefined,
    knownIds: ReadonlyMap<string, string> | undefined,
): string | undefined {
    if (existingRaw === undefined) {
        if (resurrectAfter === undefined || (knownIds !== undefined && !knownIds.has(incoming.id))) {
            return raw;
        }
        return (incoming.updatedAt ?? 0) > resurrectAfter ? raw : undefined;
    }
    const existing = JSON.parse(existingRaw) as QaapAgentConversation;
    const incomingWins = (incoming.updatedAt ?? 0) > (existing.updatedAt ?? 0);
    const winner = incomingWins ? incoming : existing;
    const loser = incomingWins ? existing : incoming;
    const winnerMessages = Array.isArray(winner.messages) ? winner.messages : [];
    const loserMessages = Array.isArray(loser.messages) ? loser.messages : [];
    const known = new Set(winnerMessages.map(message => message.id));
    const missing = loserMessages.filter(message => !known.has(message.id));
    if (missing.length === 0) {
        return incomingWins ? raw : undefined;
    }
    const messages: QaapAgentMessage[] = [...winnerMessages, ...missing]
        .map((message, index) => ({ message, index }))
        .sort((a, b) => ((a.message.createdAt ?? 0) - (b.message.createdAt ?? 0)) || a.index - b.index)
        .map(({ message }) => message);
    return JSON.stringify({ ...winner, messages });
}

function mergeHighWater(legacy: unknown, current: unknown): Record<string, number> | undefined {
    const legacyMap = parseQaapWorktreeOrdinalHighWater(legacy);
    if (legacyMap.size === 0) {
        return undefined;
    }
    const merged = parseQaapWorktreeOrdinalHighWater(current);
    for (const [key, value] of legacyMap) {
        merged.set(key, Math.max(value, merged.get(key) ?? 0));
    }
    return Object.fromEntries(merged);
}

/**
 * Reads every v2 conversation row, folding any surviving `delta:<id>` crash sidecars onto their
 * base `conv:<id>` rows, ordered oldest-first by creation time. Orphan or corrupted `delta:<id>`
 * keys are reported in `staleDeltaKeys` (when provided) and skipped safely without failing load.
 */
export function loadConversationRows(rows: QaapSqliteStore, staleDeltaKeys?: string[]): QaapLoadedConversationRow[] {
    const loadedById = new Map<string, { conversation: QaapAgentConversation; hash: string; hadDelta?: boolean }>();
    let afterKey: string | undefined;
    for (;;) {
        const page = rows.listRawPage(CONVERSATION_ROW_PREFIX, afterKey, LOAD_PAGE_ROWS);
        for (const [, json] of page) {
            const conversation = JSON.parse(json) as QaapAgentConversation;
            loadedById.set(conversation.id, { conversation, hash: hashConversationRow(json) });
        }
        if (page.length < LOAD_PAGE_ROWS) {
            break;
        }
        afterKey = page[page.length - 1][0];
    }
    let afterDeltaKey: string | undefined;
    for (;;) {
        const page = rows.listRawPage(QAAP_CONVERSATION_DELTA_ROW_PREFIX, afterDeltaKey, LOAD_PAGE_ROWS);
        for (const [deltaKey, deltaJson] of page) {
            const id = deltaKey.slice(QAAP_CONVERSATION_DELTA_ROW_PREFIX.length);
            const entry = loadedById.get(id);
            if (!entry) {
                console.warn(`[qaap-conversation-store] ignoring orphan delta sidecar ${deltaKey} (no matching conv row)`);
                staleDeltaKeys?.push(deltaKey);
                continue;
            }
            const folded = tryFoldRawConversationDelta(entry.conversation, deltaJson, id, entry.hash);
            if (!folded) {
                staleDeltaKeys?.push(deltaKey);
                continue;
            }
            entry.conversation = folded;
            entry.hadDelta = true;
        }
        if (page.length < LOAD_PAGE_ROWS) {
            break;
        }
        afterDeltaKey = page[page.length - 1][0];
    }
    return [...loadedById.values()].sort(
        (a, b) => (a.conversation.createdAt ?? a.conversation.updatedAt) - (b.conversation.createdAt ?? b.conversation.updatedAt),
    );
}

function serializeCandidateRow(
    ctx: QaapAgentConversationStoreContext,
    id: string,
    conversation: QaapAgentConversation,
    upserts: QaapSqliteRawEntry[],
    recorded: QaapSerializedRowEntry[],
    onlyRecordOnChange = false,
): { readonly chars: number; readonly changed: boolean } {
    const json = JSON.stringify(conversation);
    const hash = hashConversationRow(json);
    const changed = hash !== ctx.conversations.persistedHash(id);
    if (changed) {
        upserts.push([conversationRowKey(id), json]);
    }
    if (changed || !onlyRecordOnChange) {
        recorded.push({ id, conversation, hash });
    }
    return { chars: json.length, changed };
}

function collectHighWaterUpdate(ctx: QaapAgentConversationStoreContext, upserts: QaapSqliteRawEntry[]): string | undefined {
    const highWater = ctx.worktreeOrdinalHighWater;
    const json = highWater && highWater.size > 0 ? JSON.stringify(Object.fromEntries(highWater)) : undefined;
    if (json !== undefined && json !== ctx.persistedHighWaterJson) {
        upserts.push([QAAP_CONVERSATION_HIGH_WATER_ROW_KEY, json]);
        return json;
    }
    return undefined;
}

/**
 * Writes pending changes, recently-read rows with in-place edits, and the high-water mark in one
 * transaction. While a conversation is actively streaming with a known persisted `conv:<id>` base
 * and only volatile header fields + at most 4 messages changed, writes only a small `delta:<id>`
 * sidecar row; otherwise atomically compacts `conv:<id>` and deletes any active `delta:<id>`.
 * Returns `undefined` when nothing changed.
 */
export function writePendingConversationRows(
    ctx: QaapAgentConversationStoreContext,
    deadlineMs?: number,
    forceCompact = false,
): QaapPersistWriteStats | undefined {
    const startedAt = performance.now();
    const map = ctx.conversations;
    const activeDeltas = getActiveConversationDeltas(ctx);
    const writes = map.pendingWrites();
    const upserts: QaapSqliteRawEntry[] = [];
    const deletes: string[] = [];
    const recorded: QaapSerializedRowEntry[] = [];
    const nextDeltas: Array<readonly [string, QaapActiveConversationDeltaState]> = [];
    const clearedDeltaIds: string[] = [];
    let chars = 0;

    for (const [id, conversation] of writes.upserts) {
        const existingDelta = activeDeltas.get(id);
        const base = !forceCompact && typeof map.persistedBase === 'function' ? map.persistedBase(id) : undefined;
        const delta = base !== undefined ? buildConversationDelta(base, conversation, map.persistedHash(id)) : undefined;
        if (delta !== undefined) {
            if (delta.isEmpty) {
                if (existingDelta !== undefined) {
                    deletes.push(conversationDeltaRowKey(id));
                    clearedDeltaIds.push(id);
                }
            } else {
                const deltaJson = JSON.stringify(delta.payload);
                const deltaHash = hashConversationRow(deltaJson);
                chars += deltaJson.length;
                if (existingDelta?.deltaHash !== deltaHash) {
                    upserts.push([conversationDeltaRowKey(id), deltaJson]);
                    nextDeltas.push([id, { base, baseHash: delta.payload.baseHash, deltaHash }]);
                }
            }
            continue;
        }
        chars += serializeCandidateRow(ctx, id, conversation, upserts, recorded).chars;
        if (existingDelta !== undefined) {
            deletes.push(conversationDeltaRowKey(id));
            clearedDeltaIds.push(id);
        }
    }

    for (const id of writes.deletes) {
        deletes.push(conversationRowKey(id));
        if (activeDeltas.has(id)) {
            deletes.push(conversationDeltaRowKey(id));
            clearedDeltaIds.push(id);
        }
    }

    const checkedReads: string[] = [];
    let readChars = 0;
    for (const id of map.readSinceLastCheck()) {
        if (readChars >= QAAP_CONVERSATION_READ_CHECK_MAX_CHARS || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
            break;
        }
        checkedReads.push(id);
        const conversation = map.peek(id);
        if (conversation === undefined) {
            continue;
        }
        const existingDelta = activeDeltas.get(id);
        if (existingDelta !== undefined) {
            const delta = !forceCompact && existingDelta.base !== undefined
                ? buildConversationDelta(existingDelta.base, conversation, existingDelta.baseHash)
                : undefined;
            if (delta !== undefined && !delta.isEmpty) {
                const deltaJson = JSON.stringify(delta.payload);
                const deltaHash = hashConversationRow(deltaJson);
                readChars += deltaJson.length;
                chars += deltaJson.length;
                if (deltaHash !== existingDelta.deltaHash) {
                    upserts.push([conversationDeltaRowKey(id), deltaJson]);
                    nextDeltas.push([id, { base: existingDelta.base, baseHash: existingDelta.baseHash, deltaHash }]);
                    warnUnmarkedMutation('persist', [id]);
                }
                continue;
            }
            if (delta !== undefined && delta.isEmpty) {
                deletes.push(conversationDeltaRowKey(id));
                clearedDeltaIds.push(id);
                warnUnmarkedMutation('persist', [id]);
                continue;
            }
            const compactResult = serializeCandidateRow(ctx, id, conversation, upserts, recorded, true);
            readChars += compactResult.chars;
            chars += compactResult.chars;
            deletes.push(conversationDeltaRowKey(id));
            clearedDeltaIds.push(id);
            if (compactResult.changed) {
                warnUnmarkedMutation('persist', [id]);
            }
            continue;
        }
        const result = serializeCandidateRow(ctx, id, conversation, upserts, recorded, true);
        readChars += result.chars;
        chars += result.chars;
        if (result.changed) {
            warnUnmarkedMutation('persist', [id]);
        }
    }
    const stringifyMs = performance.now() - startedAt;
    const nextHighWater = collectHighWaterUpdate(ctx, upserts);
    if (upserts.length > 0 || deletes.length > 0) {
        ctx.getSqliteStoreV2().applyRawBatch(upserts, deletes);
    }
    for (const id of clearedDeltaIds) {
        activeDeltas.delete(id);
    }
    for (const [id, deltaState] of nextDeltas) {
        activeDeltas.set(id, deltaState);
    }
    for (const entry of recorded) {
        map.recordPersistedHash(entry.id, entry.hash, entry.conversation);
    }
    map.acknowledge(writes);
    for (const id of checkedReads) {
        map.forgetRead(id);
    }
    if (nextHighWater !== undefined) {
        ctx.persistedHighWaterJson = nextHighWater;
    }
    if (upserts.length === 0 && deletes.length === 0) {
        return undefined;
    }
    return {
        namespace: QAAP_CONVERSATION_ROWS_NAMESPACE,
        entries: upserts.length + deletes.length,
        chars,
        stringifyMs,
        totalMs: performance.now() - startedAt,
    };
}

/** Bounded round-robin sweep catching in-place mutations that bypassed `set()`. */
export async function sweepConversationRows(
    ctx: QaapAgentConversationStoreContext,
    maxChars: number = QAAP_CONVERSATION_SWEEP_MAX_CHARS,
): Promise<number> {
    writePendingConversationRows(ctx);
    const map = ctx.conversations;
    const activeDeltas = getActiveConversationDeltas(ctx);
    if (ctx.conversationSweepQueue.length === 0) {
        // Evicted cold rows are guaranteed clean on disk — only sweep hot resident rows.
        ctx.conversationSweepQueue = typeof map.hotKeys === 'function' ? map.hotKeys() : [...map.keys()];
    }
    let total = 0;
    let rewritten = 0;
    while (ctx.conversationSweepQueue.length > 0 && total < maxChars) {
        const upserts: QaapSqliteRawEntry[] = [];
        const deletes: string[] = [];
        const recorded: QaapSerializedRowEntry[] = [];
        const nextDeltas: Array<readonly [string, QaapActiveConversationDeltaState]> = [];
        const clearedDeltaIds: string[] = [];
        const warnedIds: string[] = [];
        const taken: string[] = [];
        let batchChars = 0;
        while (ctx.conversationSweepQueue.length > 0 && batchChars < QAAP_CONVERSATION_ROW_BATCH_CHARS && total + batchChars < maxChars) {
            const id = ctx.conversationSweepQueue.pop()!;
            taken.push(id);
            const conversation = map.peek(id);
            if (conversation === undefined) {
                continue;
            }
            const existingDelta = activeDeltas.get(id);
            if (existingDelta !== undefined) {
                const delta = existingDelta.base !== undefined
                    ? buildConversationDelta(existingDelta.base, conversation, existingDelta.baseHash)
                    : undefined;
                if (delta !== undefined && !delta.isEmpty) {
                    const deltaJson = JSON.stringify(delta.payload);
                    const deltaHash = hashConversationRow(deltaJson);
                    batchChars += deltaJson.length;
                    if (deltaHash !== existingDelta.deltaHash) {
                        upserts.push([conversationDeltaRowKey(id), deltaJson]);
                        nextDeltas.push([id, { base: existingDelta.base, baseHash: existingDelta.baseHash, deltaHash }]);
                        warnedIds.push(id);
                    }
                    continue;
                }
                if (delta !== undefined && delta.isEmpty) {
                    deletes.push(conversationDeltaRowKey(id));
                    clearedDeltaIds.push(id);
                    warnedIds.push(id);
                    continue;
                }
                const compactResult = serializeCandidateRow(ctx, id, conversation, upserts, recorded, true);
                batchChars += compactResult.chars;
                deletes.push(conversationDeltaRowKey(id));
                clearedDeltaIds.push(id);
                if (compactResult.changed) {
                    warnedIds.push(id);
                }
                continue;
            }
            const result = serializeCandidateRow(ctx, id, conversation, upserts, recorded, true);
            batchChars += result.chars;
            if (result.changed) {
                warnedIds.push(id);
            }
        }
        total += batchChars;
        if (upserts.length > 0 || deletes.length > 0) {
            try {
                ctx.getSqliteStoreV2().applyRawBatch(upserts, deletes);
            } catch (error) {
                ctx.conversationSweepQueue.push(...taken.reverse());
                throw error;
            }
            for (const id of clearedDeltaIds) {
                activeDeltas.delete(id);
            }
            for (const [id, deltaState] of nextDeltas) {
                activeDeltas.set(id, deltaState);
            }
            for (const entry of recorded) {
                map.recordPersistedHash(entry.id, entry.hash, entry.conversation);
            }
            map.acknowledge({ upserts: recorded.map(e => [e.id, e.conversation] as const), deletes: [] });
            rewritten += upserts.length;
            if (warnedIds.length > 0) {
                warnUnmarkedMutation('sweep', warnedIds);
            }
        }
        await yieldToEventLoop();
    }
    return rewritten;
}

/** Synchronous shutdown flush: compacts pending and active-delta rows newest-first within `budgetMs`. */
export function flushConversationRowsSync(
    ctx: QaapAgentConversationStoreContext,
    budgetMs: number = QAAP_CONVERSATION_STOP_BUDGET_MS,
): number {
    if (!ctx.conversationRowsReady) {
        return 0;
    }
    const deadline = Date.now() + budgetMs;
    const map = ctx.conversations;
    const activeDeltas = getActiveConversationDeltas(ctx);
    const store = ctx.getSqliteStoreV2();
    const { upserts: pending, deletes } = map.pendingWrites();
    const pendingIds = new Set(pending.map(([id]) => id));
    const queue: Array<readonly [string, QaapAgentConversation]> = [...pending];
    for (const id of activeDeltas.keys()) {
        if (!pendingIds.has(id)) {
            const conv = map.peek(id);
            if (conv !== undefined) {
                queue.push([id, conv]);
            }
        }
    }
    queue.sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (deletes.length > 0) {
        const deleteKeys: string[] = [];
        for (const id of deletes) {
            deleteKeys.push(conversationRowKey(id));
            if (activeDeltas.has(id)) {
                deleteKeys.push(conversationDeltaRowKey(id));
            }
        }
        store.applyRawBatch([], deleteKeys);
        for (const id of deletes) {
            activeDeltas.delete(id);
        }
        map.acknowledge({ upserts: [], deletes });
    }
    let index = 0;
    while (index < queue.length && Date.now() < deadline) {
        const batch: Array<readonly [string, QaapAgentConversation]> = [];
        const upserts: QaapSqliteRawEntry[] = [];
        const deltaDeletes: string[] = [];
        const clearedDeltaIds: string[] = [];
        const recorded: QaapSerializedRowEntry[] = [];
        let chars = 0;
        while (index < queue.length && chars < QAAP_CONVERSATION_ROW_BATCH_CHARS) {
            const entry = queue[index++];
            batch.push(entry);
            chars += serializeCandidateRow(ctx, entry[0], entry[1], upserts, recorded).chars;
            if (activeDeltas.has(entry[0])) {
                deltaDeletes.push(conversationDeltaRowKey(entry[0]));
                clearedDeltaIds.push(entry[0]);
            }
        }
        if (upserts.length > 0 || deltaDeletes.length > 0) {
            store.applyRawBatch(upserts, deltaDeletes);
        }
        for (const id of clearedDeltaIds) {
            activeDeltas.delete(id);
        }
        for (const entry of recorded) {
            map.recordPersistedHash(entry.id, entry.hash, entry.conversation);
        }
        map.acknowledge({ upserts: batch.filter(([id]) => pendingIds.has(id)), deletes: [] });
    }
    const unwritten = queue.length - index;
    if (unwritten === 0 && Date.now() < deadline) {
        writePendingConversationRows(ctx, deadline, true);
    } else if (unwritten > 0) {
        console.error(`[qaap-conversation-store] shutdown budget of ${budgetMs} ms ran out with ${unwritten} conversation row(s) unwritten; `
            + 'they keep the last persisted version.');
    }
    return unwritten;
}

export function startFullConversationSweep(ctx: QaapAgentConversationStoreContext): void {
    if (ctx.fullSweepTimer !== undefined) {
        return;
    }
    const intervalMs = resolveQaapConversationSetting(process.env.QAAP_CONVERSATION_FULL_SWEEP_MS, QAAP_CONVERSATION_FULL_SWEEP_MS);
    const maxChars = resolveQaapConversationSetting(process.env.QAAP_CONVERSATION_SWEEP_MAX_CHARS, QAAP_CONVERSATION_SWEEP_MAX_CHARS);
    ctx.fullSweepTimer = setInterval(() => {
        ctx.persistChain = (ctx.persistChain ?? Promise.resolve()).catch(() => undefined).then(async () => {
            if (!ctx.conversationRowsReady) {
                return;
            }
            try {
                await sweepConversationRows(ctx, maxChars);
                ctx.conversationWriteFailed = false;
            } catch (error) {
                ctx.conversationWriteFailed = true;
                console.warn('[qaap-conversation-store] conversation sweep failed:', error);
            }
        });
    }, intervalMs);
    ctx.fullSweepTimer.unref?.();
}

export function stopFullConversationSweep(ctx: QaapAgentConversationStoreContext): void {
    if (ctx.fullSweepTimer !== undefined) {
        clearInterval(ctx.fullSweepTimer);
        ctx.fullSweepTimer = undefined;
    }
}

function warnUnmarkedMutation(source: string, ids: readonly string[]): void {
    console.warn(`[qaap-conversation-store] ${source} found ${ids.length} conversation row(s) changed without set(): ${ids.slice(0, 10).join(', ')}. `
        + 'The change is saved now; the code that made it should build a new object and call set().');
}

const yieldToEventLoop = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));
