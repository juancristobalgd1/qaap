// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Row-per-conversation persistence (`agent-conversations.v2`): one SQLite row per conversation
// (`conv:<id>`) plus `meta:worktreeOrdinalHighWater` and `meta:legacyObserved`.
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

/** Reads every v2 conversation row, ordered oldest-first by creation time. */
export function loadConversationRows(rows: QaapSqliteStore): QaapLoadedConversationRow[] {
    const loaded: QaapLoadedConversationRow[] = [];
    let afterKey: string | undefined;
    for (;;) {
        const page = rows.listRawPage(CONVERSATION_ROW_PREFIX, afterKey, LOAD_PAGE_ROWS);
        for (const [, json] of page) {
            loaded.push({ conversation: JSON.parse(json) as QaapAgentConversation, hash: hashConversationRow(json) });
        }
        if (page.length < LOAD_PAGE_ROWS) {
            break;
        }
        afterKey = page[page.length - 1][0];
    }
    return loaded.sort((a, b) => (a.conversation.createdAt ?? a.conversation.updatedAt) - (b.conversation.createdAt ?? b.conversation.updatedAt));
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
 * transaction. Returns `undefined` when nothing changed.
 */
export function writePendingConversationRows(
    ctx: QaapAgentConversationStoreContext,
    deadlineMs?: number,
): QaapPersistWriteStats | undefined {
    const startedAt = performance.now();
    const map = ctx.conversations;
    const writes = map.pendingWrites();
    const upserts: QaapSqliteRawEntry[] = [];
    const recorded: QaapSerializedRowEntry[] = [];
    let chars = 0;
    for (const [id, conversation] of writes.upserts) {
        chars += serializeCandidateRow(ctx, id, conversation, upserts, recorded).chars;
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
        const result = serializeCandidateRow(ctx, id, conversation, upserts, recorded, true);
        readChars += result.chars;
        chars += result.chars;
        if (result.changed) {
            warnUnmarkedMutation('persist', [id]);
        }
    }
    const stringifyMs = performance.now() - startedAt;
    const nextHighWater = collectHighWaterUpdate(ctx, upserts);
    if (upserts.length > 0 || writes.deletes.length > 0) {
        ctx.getSqliteStoreV2().applyRawBatch(upserts, writes.deletes.map(conversationRowKey));
    }
    map.acknowledge(writes);
    for (const entry of recorded) {
        map.recordPersistedHash(entry.id, entry.hash, entry.conversation);
    }
    for (const id of checkedReads) {
        map.forgetRead(id);
    }
    if (nextHighWater !== undefined) {
        ctx.persistedHighWaterJson = nextHighWater;
    }
    if (upserts.length === 0 && writes.deletes.length === 0) {
        return undefined;
    }
    return {
        namespace: QAAP_CONVERSATION_ROWS_NAMESPACE,
        entries: upserts.length + writes.deletes.length,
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
    if (ctx.conversationSweepQueue.length === 0) {
        // Evicted cold rows are guaranteed clean on disk — only sweep hot resident rows.
        ctx.conversationSweepQueue = typeof map.hotKeys === 'function' ? map.hotKeys() : [...map.keys()];
    }
    let total = 0;
    let rewritten = 0;
    while (ctx.conversationSweepQueue.length > 0 && total < maxChars) {
        const upserts: QaapSqliteRawEntry[] = [];
        const recorded: QaapSerializedRowEntry[] = [];
        const taken: string[] = [];
        let batchChars = 0;
        while (ctx.conversationSweepQueue.length > 0 && batchChars < QAAP_CONVERSATION_ROW_BATCH_CHARS && total + batchChars < maxChars) {
            const id = ctx.conversationSweepQueue.pop()!;
            taken.push(id);
            const conversation = map.peek(id);
            if (conversation !== undefined) {
                batchChars += serializeCandidateRow(ctx, id, conversation, upserts, recorded, true).chars;
            }
        }
        total += batchChars;
        if (upserts.length > 0) {
            try {
                ctx.getSqliteStoreV2().applyRawBatch(upserts, []);
            } catch (error) {
                ctx.conversationSweepQueue.push(...taken.reverse());
                throw error;
            }
            for (const entry of recorded) {
                map.recordPersistedHash(entry.id, entry.hash, entry.conversation);
            }
            map.acknowledge({ upserts: recorded.map(e => [e.id, e.conversation] as const), deletes: [] });
            rewritten += upserts.length;
            warnUnmarkedMutation('sweep', recorded.map(e => e.id));
        }
        await yieldToEventLoop();
    }
    return rewritten;
}

/** Synchronous shutdown flush: newest pending rows first, strictly bounded by `budgetMs`. */
export function flushConversationRowsSync(
    ctx: QaapAgentConversationStoreContext,
    budgetMs: number = QAAP_CONVERSATION_STOP_BUDGET_MS,
): number {
    if (!ctx.conversationRowsReady) {
        return 0;
    }
    const deadline = Date.now() + budgetMs;
    const map = ctx.conversations;
    const store = ctx.getSqliteStoreV2();
    const { upserts: pending, deletes } = map.pendingWrites();
    const queue = [...pending].sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (deletes.length > 0) {
        store.applyRawBatch([], deletes.map(conversationRowKey));
        map.acknowledge({ upserts: [], deletes });
    }
    let index = 0;
    while (index < queue.length && Date.now() < deadline) {
        const batch: Array<readonly [string, QaapAgentConversation]> = [];
        const upserts: QaapSqliteRawEntry[] = [];
        const recorded: QaapSerializedRowEntry[] = [];
        let chars = 0;
        while (index < queue.length && chars < QAAP_CONVERSATION_ROW_BATCH_CHARS) {
            const entry = queue[index++];
            batch.push(entry);
            chars += serializeCandidateRow(ctx, entry[0], entry[1], upserts, recorded).chars;
        }
        if (upserts.length > 0) {
            store.applyRawBatch(upserts, []);
        }
        map.acknowledge({ upserts: batch, deletes: [] });
        for (const entry of recorded) {
            map.recordPersistedHash(entry.id, entry.hash, entry.conversation);
        }
    }
    const unwritten = queue.length - index;
    if (unwritten === 0 && Date.now() < deadline) {
        writePendingConversationRows(ctx, deadline);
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
