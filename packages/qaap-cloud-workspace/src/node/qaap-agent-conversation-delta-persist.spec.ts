// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sinon from 'sinon';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentConversation, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import {
    QAAP_CONVERSATION_LEGACY_NAMESPACE,
    QAAP_CONVERSATION_ROWS_NAMESPACE,
    activeConversationDeltaCount,
    QAAP_CONVERSATION_DELTA_VERSION,
    applyConversationDelta,
    buildConversationDelta,
    conversationDeltaRowKey,
    conversationRowKey,
    hasActiveConversationDelta,
    hashConversationRow,
    loadConversationRow,
    loadConversationRows,
    sweepConversationRows,
} from './qaap-agent-conversation-store-rows';

const STORE_MODULE = require.resolve('@theia/qaap-persistence/lib/node/qaap-sqlite-store');
const ROWS_MODULE = path.join(__dirname, 'qaap-agent-conversation-store-rows.js');
const MAP_MODULE = path.join(__dirname, 'qaap-tracked-conversation-map.js');

class DeltaTestStore extends QaapAgentConversationStore {

    private legacyForTest: QaapSqliteStore | undefined;
    private rowsForTest: QaapSqliteStore | undefined;

    constructor(readonly databasePath: string) {
        super();
        (this as unknown as { taskRunner: unknown }).taskRunner = { whenRecovered: async (): Promise<void> => undefined };
        (this as unknown as { sseBatcher: QaapAgentConversationSseBatcher }).sseBatcher =
            new QaapAgentConversationSseBatcher(() => { /* ignore SSE */ });
    }

    override getSqliteStore(): QaapSqliteStore {
        return this.legacyForTest ??= new QaapSqliteStore({ databasePath: this.databasePath, namespace: QAAP_CONVERSATION_LEGACY_NAMESPACE });
    }

    override getSqliteStoreV2(): QaapSqliteStore {
        return this.rowsForTest ??= new QaapSqliteStore({ databasePath: this.databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
    }

    override isTurnGraphEnabled(): boolean {
        return false;
    }

    override startTurnWatchdog(): void {
        /* no-op: no timers in these specs */
    }

    override captureGitSha(): string | undefined {
        return undefined;
    }
}

function makeLargeConversation(id: string, targetBytes: number, messageCount = 100): QaapAgentConversation {
    const perMessage = Math.max(128, Math.floor(targetBytes / messageCount));
    const messages: QaapAgentMessage[] = [];
    for (let i = 0; i < messageCount; i++) {
        messages.push({
            id: `${id}-m${i}`,
            role: i % 2 === 0 ? 'user' : 'agent',
            content: `${i}:`.padEnd(perMessage, 'a'),
            createdAt: 1000 + i,
        });
    }
    return {
        id,
        cwd: '/tmp/project',
        agentId: 'qaiq',
        title: `Large ${id}`,
        status: 'idle',
        interactionModeId: 'agent',
        createdAt: 1000,
        updatedAt: 2000,
        messages,
    };
}

function rawV2Rows(databasePath: string): Array<{ key: string; value: string }> {
    const database = new DatabaseSync(databasePath);
    try {
        return database.prepare('SELECT key, value FROM qaap_kv WHERE namespace = ? ORDER BY key')
            .all(QAAP_CONVERSATION_ROWS_NAMESPACE) as Array<{ key: string; value: string }>;
    } finally {
        database.close();
    }
}

function integrityCheck(databasePath: string): string {
    const database = new DatabaseSync(databasePath);
    try {
        return (database.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    } finally {
        database.close();
    }
}

describe('QaapAgentConversationStore active-turn sidecar delta persistence', function (): void {
    this.timeout(90_000);

    let directory: string;
    let databasePath: string;
    let stores: DeltaTestStore[];
    let consoleWarn: sinon.SinonStub;
    let consoleInfo: sinon.SinonStub;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-delta-persist-'));
        databasePath = path.join(directory, 'index.sqlite');
        stores = [];
        consoleWarn = sinon.stub(console, 'warn');
        consoleInfo = sinon.stub(console, 'info');
    });

    afterEach(() => {
        for (const store of stores) {
            store.onStop();
        }
        consoleWarn.restore();
        consoleInfo.restore();
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    function seedV2(conversations: QaapAgentConversation[]): void {
        const rows = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        rows.withTransaction(() => {
            for (const conv of conversations) {
                rows.applyRawBatch([[conversationRowKey(conv.id), JSON.stringify(conv)]], []);
            }
            rows.recordMigration(QAAP_CONVERSATION_LEGACY_NAMESPACE);
        });
    }

    async function restoreStore(): Promise<DeltaTestStore> {
        const store = new DeltaTestStore(databasePath);
        stores.push(store);
        await store.restoreFromDisk();
        return store;
    }

    it('writes only delta:<id> during streaming ticks on a 2 MB conversation and atomically compacts on settle', async () => {
        const large = makeLargeConversation('big-1', 2 * 1024 * 1024, 100);
        seedV2([large]);
        const store = await restoreStore();
        const applyBatch = sinon.spy(store.getSqliteStoreV2(), 'applyRawBatch');

        let current = store.conversations.peek('big-1')!;
        let streamedBytesWritten = 0;
        const agentMsgId = 'big-1-stream-agent';

        // 40 streaming ticks updating the single tail agent message and volatile headers.
        for (let tick = 1; tick <= 40; tick++) {
            const agentMessage: QaapAgentMessage = {
                id: agentMsgId,
                role: 'agent',
                content: `Chunk ${tick}: ${'z'.repeat(tick * 80)}`,
                createdAt: 3000,
                runActive: true,
                traceEvents: [{ type: 'assistant_text', id: 'text-0', content: `Chunk ${tick}`, status: 'streaming' }],
            };
            const messages = tick === 1
                ? [...current.messages, agentMessage]
                : [...current.messages.slice(0, -1), agentMessage];
            current = {
                ...current,
                status: 'streaming',
                updatedAt: 3000 + tick,
                contextWindowSize: 200_000,
                contextUsageEstimated: true,
                turnPhase: tick < 20 ? { kind: 'verifying', status: 'running', attempt: 0, maxAttempts: 2, startedAt: 3000 } : undefined,
                messages,
            };
            store.conversations.set('big-1', current);
            await store.persist();

            const lastCall = applyBatch.lastCall;
            const upsertKeys = lastCall.args[0].map(([key]: readonly [string, string]) => key);
            expect(upsertKeys, `tick ${tick} must write delta:<id> only`).to.deep.equal([conversationDeltaRowKey('big-1')]);
            expect(lastCall.args[1], `tick ${tick} must not delete`).to.deep.equal([]);
            streamedBytesWritten += Buffer.byteLength(lastCall.args[0][0][1], 'utf8');
        }

        expect(hasActiveConversationDelta(store, 'big-1')).to.equal(true);
        // 40 ticks on a 2 MB conversation would be ~80 MB without sidecar deltas; with deltas it is < 250 KB.
        expect(streamedBytesWritten).to.be.lessThan(250 * 1024);

        const rowsMidTurn = rawV2Rows(databasePath);
        expect(rowsMidTurn.map(r => r.key)).to.include.members([conversationRowKey('big-1'), conversationDeltaRowKey('big-1')]);
        // Base conv:<id> on disk still has the original 100 messages while delta holds message 101.
        const rawConvMid = JSON.parse(rowsMidTurn.find(r => r.key === conversationRowKey('big-1'))!.value) as QaapAgentConversation;
        expect(rawConvMid.messages).to.have.length(100);

        // Turn settles to idle -> atomic compaction: write conv:<id> + delete delta:<id> in ONE transaction!
        const settled: QaapAgentConversation = {
            ...current,
            status: 'idle',
            updatedAt: 9999,
            messages: [
                ...current.messages.slice(0, -1),
                { ...current.messages[current.messages.length - 1], runActive: undefined },
            ],
        };
        store.conversations.set('big-1', settled);
        await store.persist();

        const compactCall = applyBatch.lastCall;
        expect(compactCall.args[0].map(([key]: readonly [string, string]) => key)).to.deep.equal([conversationRowKey('big-1')]);
        expect(compactCall.args[1]).to.deep.equal([conversationDeltaRowKey('big-1')]);
        expect(hasActiveConversationDelta(store, 'big-1')).to.equal(false);
        expect(activeConversationDeltaCount(store)).to.equal(0);

        const rowsAfter = rawV2Rows(databasePath);
        expect(rowsAfter.some(r => r.key === conversationDeltaRowKey('big-1'))).to.equal(false);
        const compacted = JSON.parse(rowsAfter.find(r => r.key === conversationRowKey('big-1'))!.value) as QaapAgentConversation;
        expect(compacted).to.deep.equal(JSON.parse(JSON.stringify(settled)));
    });

    it('recovers exact byte-for-byte state after a mid-streaming crash for single-stream and 3 parallel variants, and compacts on restore', async () => {
        const single = makeLargeConversation('single-1', 512 * 1024, 40);
        const parallel = makeLargeConversation('parallel-3', 512 * 1024, 40);
        seedV2([single, parallel]);
        const store = await restoreStore();

        // Single-stream update with volatile header set & then cleared (turnPhase cleared, providerRetry set).
        const sBase = store.conversations.peek('single-1')!;
        const sStream: QaapAgentConversation = {
            ...sBase,
            status: 'streaming',
            updatedAt: 5001,
            contextWindowSize: 128_000,
            contextUsageEstimated: true,
            providerRetry: { attempt: 1, maxAttempts: 3, delayMs: 2000 },
            messages: [
                ...sBase.messages,
                { id: 'single-a1', role: 'agent', content: 'live streaming reply', createdAt: 5001, runActive: true },
            ],
        };
        store.conversations.set('single-1', sStream);

        // Parallel variants: 1 historical message updated + 3 concurrent tail messages appended (= 4 changed messages).
        const pBase = store.conversations.peek('parallel-3')!;
        const pUpdatedHist: QaapAgentMessage = { ...pBase.messages[pBase.messages.length - 1], content: 'updated tail user' };
        const pStream: QaapAgentConversation = {
            ...pBase,
            status: 'streaming',
            updatedAt: 6001,
            messages: [
                ...pBase.messages.slice(0, -1),
                pUpdatedHist,
                { id: 'var-1', role: 'agent', content: 'variant 1 partial', createdAt: 6001, runActive: true },
                { id: 'var-2', role: 'agent', content: 'variant 2 partial', createdAt: 6002, runActive: true },
                { id: 'var-3', role: 'agent', content: 'variant 3 partial', createdAt: 6003, runActive: true },
            ],
        };
        store.conversations.set('parallel-3', pStream);
        await store.persist();

        // Both must be stored via delta sidecars.
        expect(hasActiveConversationDelta(store, 'single-1')).to.equal(true);
        expect(hasActiveConversationDelta(store, 'parallel-3')).to.equal(true);

        // Simulate hard crash: close SQLite WITHOUT calling store.onStop()!
        stores.pop();
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);

        // 1. Direct loadConversationRows & loadConversationRow must recover EXACT deep-equal live state.
        const freshRows = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        const recovered = loadConversationRows(freshRows);
        const recSingle = recovered.find(r => r.conversation.id === 'single-1')!;
        const recParallel = recovered.find(r => r.conversation.id === 'parallel-3')!;
        expect(recSingle.hadDelta).to.equal(true);
        expect(recParallel.hadDelta).to.equal(true);
        expect(recSingle.conversation).to.deep.equal(JSON.parse(JSON.stringify(sStream)));
        expect(recParallel.conversation).to.deep.equal(JSON.parse(JSON.stringify(pStream)));
        expect(loadConversationRow(freshRows, 'single-1')).to.deep.equal(JSON.parse(JSON.stringify(sStream)));
        expect(loadConversationRow(freshRows, 'parallel-3')).to.deep.equal(JSON.parse(JSON.stringify(pStream)));

        // 2. Full store restore folds deltas, recovers streamed content, compacts conv:<id>, and removes delta:<id>.
        const restored = await restoreStore();
        expect(restored.conversations.peek('single-1')!.messages.map(m => m.id)).to.include('single-a1');
        expect(restored.conversations.peek('parallel-3')!.messages.map(m => m.id)).to.include.members(['var-1', 'var-2', 'var-3']);
        expect(rawV2Rows(databasePath).filter(r => r.key.startsWith('delta:'))).to.deep.equal([]);
    });

    it('handles orphan and corrupted delta:<id> rows without crashing startup and cleans them up', async () => {
        const base = makeLargeConversation('good-1', 32 * 1024, 10);
        seedV2([base]);
        const rows = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        rows.applyRawBatch([
            [conversationDeltaRowKey('orphan-missing'), JSON.stringify({ version: 1, id: 'orphan-missing', baseMessageCount: 0 })],
            [conversationDeltaRowKey('good-1'), '{not valid json!!!'],
            [conversationDeltaRowKey('bad-shape'), JSON.stringify({ version: 99, id: 'bad-shape' })],
        ], []);

        // Direct loadConversationRow ignores corrupt delta and returns base safely.
        expect(loadConversationRow(rows, 'good-1')).to.deep.equal(base);

        // Full store restore succeeds, keeps base intact, and removes stale/corrupt delta rows.
        const store = await restoreStore();
        expect(store.conversations.peek('good-1')).to.deep.equal(base);
        expect(store.conversations.has('orphan-missing')).to.equal(false);
        expect(rawV2Rows(databasePath).filter(r => r.key.startsWith('delta:'))).to.deep.equal([]);

        // Also validate applyConversationDelta rejects prototype/non-volatile keys and bad indices (each with the right base hash).
        const baseHash = hashConversationRow(JSON.stringify(base));
        const version = QAAP_CONVERSATION_DELTA_VERSION;
        expect(applyConversationDelta(base, { version, id: 'good-1', baseMessageCount: 10, baseHash, header: { title: 'forged' } }, baseHash)).to.equal(undefined);
        expect(applyConversationDelta(base, { version, id: 'good-1', baseMessageCount: 10, baseHash, header: { ['__proto__']: {} } }, baseHash)).to.equal(undefined);
        expect(applyConversationDelta(base, { version, id: 'good-1', baseMessageCount: 99, baseHash }, baseHash)).to.equal(undefined);
        expect(applyConversationDelta(base, {
            version, id: 'good-1', baseMessageCount: 10, baseHash,
            updatedMessages: [{ index: 0, message: { id: 'wrong-id', role: 'user', content: 'x', createdAt: 1 } }],
        }, baseHash)).to.equal(undefined);
    });

    it('triggers immediate atomic compaction on rewind, checkpoint/title change, or >4 changed messages mid-streaming', async () => {
        const base = makeLargeConversation('comp-1', 128 * 1024, 20);
        seedV2([base]);
        const store = await restoreStore();
        const applyBatch = sinon.spy(store.getSqliteStoreV2(), 'applyRawBatch');

        // Start streaming -> writes delta:<id>.
        let cur = store.conversations.peek('comp-1')!;
        cur = {
            ...cur,
            status: 'streaming',
            updatedAt: 3001,
            messages: [...cur.messages, { id: 'a1', role: 'agent', content: 'part 1', createdAt: 3001 }],
        };
        store.conversations.set('comp-1', cur);
        await store.persist();
        expect(applyBatch.lastCall.args[0].map(([k]: readonly [string, string]) => k)).to.deep.equal([conversationDeltaRowKey('comp-1')]);

        // Case 1: Title change mid-streaming -> atomic compaction + delta deleted.
        cur = { ...cur, title: 'Renamed mid-stream', updatedAt: 3002 };
        store.conversations.set('comp-1', cur);
        await store.persist();
        expect(applyBatch.lastCall.args[0].map(([k]: readonly [string, string]) => k)).to.deep.equal([conversationRowKey('comp-1')]);
        expect(applyBatch.lastCall.args[1]).to.deep.equal([conversationDeltaRowKey('comp-1')]);
        expect(hasActiveConversationDelta(store, 'comp-1')).to.equal(false);

        // Next streaming tick immediately resumes delta fast path against the new compacted base!
        cur = {
            ...cur,
            updatedAt: 3003,
            messages: [...cur.messages.slice(0, -1), { id: 'a1', role: 'agent', content: 'part 2', createdAt: 3001 }],
        };
        store.conversations.set('comp-1', cur);
        await store.persist();
        expect(applyBatch.lastCall.args[0].map(([k]: readonly [string, string]) => k)).to.deep.equal([conversationDeltaRowKey('comp-1')]);

        // Case 2: Checkpoint added mid-streaming -> atomic compaction + delta deleted.
        cur = {
            ...cur,
            updatedAt: 3004,
            checkpoints: [{ id: 'cp1', messageId: 'comp-1-m0', label: 'cp', commit: 'abc', ref: 'refs/qaap/checkpoints/comp-1/1', capturedAt: 3004 }],
        };
        store.conversations.set('comp-1', cur);
        await store.persist();
        expect(applyBatch.lastCall.args[0].map(([k]: readonly [string, string]) => k)).to.deep.equal([conversationRowKey('comp-1')]);
        expect(applyBatch.lastCall.args[1]).to.deep.equal([conversationDeltaRowKey('comp-1')]);

        // Resume delta, then Case 3: Rewind (message deletion) mid-streaming -> atomic compaction + delta deleted.
        cur = {
            ...cur,
            updatedAt: 3005,
            messages: [...cur.messages, { id: 'a2', role: 'agent', content: 'extra', createdAt: 3005 }],
        };
        store.conversations.set('comp-1', cur);
        await store.persist();
        expect(applyBatch.lastCall.args[0].map(([k]: readonly [string, string]) => k)).to.deep.equal([conversationDeltaRowKey('comp-1')]);

        cur = { ...cur, updatedAt: 3006, messages: cur.messages.slice(0, 5) };
        store.conversations.set('comp-1', cur);
        await store.persist();
        expect(applyBatch.lastCall.args[0].map(([k]: readonly [string, string]) => k)).to.deep.equal([conversationRowKey('comp-1')]);
        expect(applyBatch.lastCall.args[1]).to.deep.equal([conversationDeltaRowKey('comp-1')]);

        // Case 4: >4 messages appended in one tick -> compaction.
        expect(buildConversationDelta(cur, {
            ...cur,
            updatedAt: 3007,
            messages: [
                ...cur.messages,
                { id: 'x1', role: 'agent', content: '1', createdAt: 1 },
                { id: 'x2', role: 'agent', content: '2', createdAt: 2 },
                { id: 'x3', role: 'agent', content: '3', createdAt: 3 },
                { id: 'x4', role: 'agent', content: '4', createdAt: 4 },
                { id: 'x5', role: 'agent', content: '5', createdAt: 5 },
            ],
        }, 'hash-unused')).to.equal(undefined);
    });

    it('deletes both conv:<id> and delta:<id> atomically when deleting a conversation mid-streaming', async () => {
        const base = makeLargeConversation('del-1', 64 * 1024, 10);
        seedV2([base]);
        const store = await restoreStore();
        const applyBatch = sinon.spy(store.getSqliteStoreV2(), 'applyRawBatch');

        const cur = store.conversations.peek('del-1')!;
        store.conversations.set('del-1', {
            ...cur,
            status: 'streaming',
            updatedAt: 4000,
            messages: [...cur.messages, { id: 'live-a', role: 'agent', content: 'streaming', createdAt: 4000 }],
        });
        await store.persist();
        expect(hasActiveConversationDelta(store, 'del-1')).to.equal(true);

        store.conversations.delete('del-1');
        await store.persist();

        expect(applyBatch.lastCall.args[0]).to.deep.equal([]);
        expect(applyBatch.lastCall.args[1]).to.deep.equal([conversationRowKey('del-1'), conversationDeltaRowKey('del-1')]);
        expect(hasActiveConversationDelta(store, 'del-1')).to.equal(false);
        expect(rawV2Rows(databasePath).filter(r => r.key.includes('del-1'))).to.deep.equal([]);
    });

    it('does not falsely warn or rewrite conv:<id> when an active-delta conversation is read via get() or swept', async () => {
        const base = makeLargeConversation('read-1', 256 * 1024, 20);
        seedV2([base]);
        const store = await restoreStore();
        const applyBatch = sinon.spy(store.getSqliteStoreV2(), 'applyRawBatch');

        const cur = store.conversations.peek('read-1')!;
        store.conversations.set('read-1', {
            ...cur,
            status: 'streaming',
            updatedAt: 5000,
            messages: [...cur.messages, { id: 'read-a', role: 'agent', content: 'live', createdAt: 5000 }],
        });
        await store.persist();
        expect(applyBatch.callCount).to.equal(1);

        // Read via get() (e.g. applyTaskTurnPhase) without mutating, then persist & sweep.
        store.conversations.get('read-1');
        await store.persist();
        await sweepConversationRows(store);

        expect(applyBatch.callCount).to.equal(1);
        expect(consoleWarn.args.flat().join(' ')).to.not.contain('changed without set()');
        expect(hasActiveConversationDelta(store, 'read-1')).to.equal(true);

        // Clean shutdown compacts the active delta even though dirtyIds is empty.
        store.onStop();
        expect(hasActiveConversationDelta(store, 'read-1')).to.equal(false);
        expect(rawV2Rows(databasePath).some(r => r.key === conversationDeltaRowKey('read-1'))).to.equal(false);
        const finalConv = JSON.parse(rawV2Rows(databasePath).find(r => r.key === conversationRowKey('read-1'))!.value) as QaapAgentConversation;
        expect(finalConv.messages.some(m => m.id === 'read-a')).to.equal(true);
    });

    it('never leaks persistedBase references past cold LRU maxHotEntries=48 and allows immediate eviction after clean set()', async () => {
        const total = 70;
        const convs = Array.from({ length: total }, (_, i) => makeLargeConversation(`lru-${i}`, 8 * 1024, 4));
        seedV2(convs);
        const store = await restoreStore();

        expect(store.conversations.size).to.equal(total);
        expect(store.conversations.hotSize).to.equal(48);
        expect(store.conversations.coldSize).to.equal(total - 48);
        expect(store.conversations.persistedBaseSize).to.equal(48);

        // Stream on a cold conversation (hydrates it), persist delta, settle, then touch other rows -> evicted cleanly!
        const hydrated = store.conversations.get('lru-0')!;
        store.conversations.set('lru-0', {
            ...hydrated,
            status: 'streaming',
            updatedAt: 9001,
            messages: [...hydrated.messages, { id: 'lru-0-a', role: 'agent', content: 'hello', createdAt: 9001 }],
        });
        await store.persist();
        expect(hasActiveConversationDelta(store, 'lru-0')).to.equal(true);

        // Settle lru-0 -> compacted and delta cleared. The clean set is re-checked once by the next persist, which releases it.
        const settled = { ...store.conversations.peek('lru-0')!, status: 'idle' as const, updatedAt: 9002 };
        store.conversations.set('lru-0', settled);
        await store.persist();
        expect(hasActiveConversationDelta(store, 'lru-0')).to.equal(false);
        await store.persist();
        expect(store.conversations.readSinceLastCheck()).to.deep.equal([]);

        // Create and persist 55 more idle conversations -> hotSize and persistedBaseSize stay strictly <= 48!
        for (let i = total; i < total + 55; i++) {
            const c = makeLargeConversation(`lru-${i}`, 8 * 1024, 4);
            store.conversations.set(c.id, c);
            await store.persist();
        }
        expect(store.conversations.hotSize).to.equal(48);
        expect(store.conversations.persistedBaseSize).to.equal(48);
        expect(store.conversations.peek('lru-0'), 'lru-0 must have been evicted to cold storage').to.equal(undefined);
        expect(store.conversations.coldSize).to.equal(total + 55 - 48);
    });

    it('survives a 50-iteration real SIGKILL crash loop mid-streaming with zero lost confirmed writes', async () => {
        const ITERATIONS = 50;
        const base = makeLargeConversation('crash-loop', 256 * 1024, 30);
        seedV2([base]);
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);

        const workerCode = `
            const { QaapSqliteStore } = require(${JSON.stringify(STORE_MODULE)});
            const rowsMod = require(${JSON.stringify(ROWS_MODULE)});
            const { QaapTrackedConversationMap } = require(${JSON.stringify(MAP_MODULE)});
            const dbPath = process.argv[1];
            const iter = Number(process.argv[2]);
            const store = new QaapSqliteStore({ databasePath: dbPath, namespace: rowsMod.QAAP_CONVERSATION_ROWS_NAMESPACE });
            const map = new QaapTrackedConversationMap();
            const ctx = {
                conversations: map,
                conversationRowsReady: true,
                conversationSweepQueue: [],
                persistedHighWaterJson: undefined,
                getSqliteStoreV2: () => store,
            };
            const loaded = rowsMod.loadConversationRows(store);
            for (const row of loaded) {
                map.load(row.conversation.id, row.conversation, row.hash, row.hadDelta ? { hasPersistedBase: false } : undefined);
                if (row.hadDelta) {
                    rowsMod.markLoadedConversationDelta(ctx, row.conversation.id);
                    map.markDirty(row.conversation.id);
                }
            }
            // Compact any prior crash delta first (just like restoreFromDisk), then start streaming ticks.
            rowsMod.writePendingConversationRows(ctx);
            let conv = map.peek('crash-loop');
            const baseMsgId = 'iter-' + iter + '-agent';
            const compactAt = iter % 5 === 0 ? 4 : -1;
            let seq = 0;
            const step = () => {
                seq++;
                const isCompact = seq === compactAt;
                const agentMsg = {
                    id: baseMsgId,
                    role: 'agent',
                    content: 'iter=' + iter + ',seq=' + seq + ':' + 'x'.repeat(256),
                    createdAt: 10_000 + iter * 100,
                };
                const existingIdx = conv.messages.findIndex(m => m.id === baseMsgId);
                const messages = existingIdx >= 0
                    ? [...conv.messages.slice(0, existingIdx), agentMsg, ...conv.messages.slice(existingIdx + 1)]
                    : [...conv.messages, agentMsg];
                conv = {
                    ...conv,
                    status: isCompact ? 'idle' : 'streaming',
                    updatedAt: 10_000 + iter * 100 + seq,
                    messages,
                };
                map.set('crash-loop', conv);
                rowsMod.writePendingConversationRows(ctx);
                process.stdout.write(seq + '\\n');
                setImmediate(step);
            };
            step();
        `;

        for (let iter = 1; iter <= ITERATIONS; iter++) {
            const killAfterTicks = (iter % 7) + 2; // 2..8 confirmed ticks before SIGKILL
            const child = spawn(process.execPath, ['-e', workerCode, databasePath, String(iter)], {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stderr = '';
            child.stderr!.on('data', chunk => { stderr += chunk; });
            const confirmedSeq = await new Promise<number>((resolve, reject) => {
                let out = '';
                child.stdout!.on('data', chunk => {
                    out += chunk;
                    const lines = out.split('\n').filter(Boolean);
                    if (lines.length >= killAfterTicks && !child.killed) {
                        child.kill('SIGKILL');
                    }
                });
                child.on('error', reject);
                child.on('close', () => {
                    const completeLines = out.endsWith('\n')
                        ? out.slice(0, -1).split('\n').filter(Boolean)
                        : out.split('\n').slice(0, -1).filter(Boolean);
                    resolve(completeLines.length > 0 ? Number(completeLines[completeLines.length - 1]) : 0);
                });
            });

            expect(confirmedSeq, `iter ${iter} stderr: ${stderr}`).to.be.at.least(killAfterTicks);
            expect(integrityCheck(databasePath), `iter ${iter} integrity`).to.equal('ok');

            const verifyStore = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
            const recovered = loadConversationRows(verifyStore);
            expect(recovered, `iter ${iter} row count`).to.have.length(1);
            const recConv = recovered[0].conversation;
            const agentMsg = recConv.messages.find(m => m.id === `iter-${iter}-agent`);
            expect(agentMsg, `iter ${iter} missing confirmed message`).to.not.equal(undefined);
            const match = /^iter=(\d+),seq=(\d+):/.exec(agentMsg!.content);
            expect(Boolean(match), `iter ${iter} malformed content`).to.equal(true);
            expect(Number(match![1])).to.equal(iter);
            expect(Number(match![2]), `iter ${iter} lost confirmed write`).to.be.at.least(confirmedSeq);
            QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        }

        // Final restore compacts everything cleanly leaving 0 delta rows.
        const finalStore = await restoreStore();
        expect(finalStore.conversations.peek('crash-loop')!.messages.length).to.equal(30 + ITERATIONS);
        expect(rawV2Rows(databasePath).filter(r => r.key.startsWith('delta:'))).to.deep.equal([]);
    });

    /** Simulates a process crash: the store is not stopped, so its pending state is never flushed. */
    function simulateCrash(store: DeltaTestStore): void {
        stores.splice(stores.indexOf(store), 1);
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
    }

    it('ignores a crash delta after an older build rewrote the row with the same message count (rollback)', async () => {
        const base = makeLargeConversation('rollback-1', 16 * 1024, 10);
        seedV2([base]);
        const store = await restoreStore();
        const partial = store.conversations.peek('rollback-1')!;
        const tail = partial.messages[9];
        store.conversations.set('rollback-1', {
            ...partial,
            status: 'streaming',
            updatedAt: 7001,
            messages: [...partial.messages.slice(0, 9), { ...tail, content: `${tail.content} and more streamed text` }],
        });
        await store.persist();
        expect(rawV2Rows(databasePath).some(r => r.key === conversationDeltaRowKey('rollback-1'))).to.equal(true);
        simulateCrash(store);

        // The older build ignores delta:<id> and finishes the reply in place: same count, the delta row is left untouched.
        const finished: QaapAgentConversation = {
            ...partial,
            status: 'idle',
            updatedAt: 8000,
            messages: [...partial.messages.slice(0, 9), { ...tail, content: 'the finished reply' }],
        };
        const olderBuild = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        olderBuild.applyRawBatch([[conversationRowKey('rollback-1'), JSON.stringify(finished)]], []);
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);

        const restored = await restoreStore();
        expect(restored.conversations.peek('rollback-1')).to.deep.equal(JSON.parse(JSON.stringify(finished)));
        expect(rawV2Rows(databasePath).some(r => r.key === conversationDeltaRowKey('rollback-1'))).to.equal(false);
    });

    it('ignores a delta without a base hash on load, and never delta-encodes a base whose hash is unknown', async () => {
        const base = makeLargeConversation('nohash-1', 16 * 1024, 10);
        seedV2([base]);
        const next: QaapAgentConversation = {
            ...base,
            status: 'streaming',
            updatedAt: 7100,
            messages: [...base.messages, { id: 'nh-a', role: 'agent', content: 'streamed', createdAt: 7100 }],
        };
        expect(buildConversationDelta(base, next, undefined), 'unknown base hash must compact').to.equal(undefined);

        const payload = buildConversationDelta(base, next, 'some-other-row-hash')!.payload;
        const withoutHash: Record<string, unknown> = { ...payload, baseHash: undefined };
        const rows = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        rows.applyRawBatch([[conversationDeltaRowKey('nohash-1'), JSON.stringify(withoutHash)]], []);

        expect(loadConversationRow(rows, 'nohash-1')).to.deep.equal(base);
        const store = await restoreStore();
        expect(store.conversations.peek('nohash-1')).to.deep.equal(base);
        expect(rawV2Rows(databasePath).some(r => r.key === conversationDeltaRowKey('nohash-1'))).to.equal(false);
    });

    it('hydrating a cold row whose delta sidecar folds records no persisted base and compacts on the next write', async () => {
        const convs = Array.from({ length: 70 }, (_, i) => makeLargeConversation(`hyd-${i}`, 8 * 1024, 4));
        seedV2(convs);
        const store = await restoreStore();
        expect(store.conversations.peek('hyd-0'), 'hyd-0 must be cold').to.equal(undefined);

        // A sidecar for a cold row cannot arise in normal flow (only streaming rows get one, and those stay hot).
        const rows = store.getSqliteStoreV2();
        const diskBase = loadConversationRow(rows, 'hyd-0')!;
        const next: QaapAgentConversation = {
            ...diskBase,
            status: 'streaming',
            updatedAt: 9100,
            messages: [...diskBase.messages, { id: 'hyd-a', role: 'agent', content: 'sidecar', createdAt: 9100 }],
        };
        const payload = buildConversationDelta(diskBase, next, hashConversationRow(rows.getRaw(conversationRowKey('hyd-0'))!))!.payload;
        rows.applyRawBatch([[conversationDeltaRowKey('hyd-0'), JSON.stringify(payload)]], []);

        const hydrated = store.conversations.get('hyd-0')!;
        expect(hydrated.messages.map(m => m.id)).to.include('hyd-a');
        expect(store.conversations.persistedBase('hyd-0'), 'a folded hydrate is not the row on disk').to.equal(undefined);
        expect(hasActiveConversationDelta(store, 'hyd-0')).to.equal(true);

        await store.persist();
        expect(rawV2Rows(databasePath).some(r => r.key === conversationDeltaRowKey('hyd-0'))).to.equal(false);
        const onDisk = rawV2Rows(databasePath).find(r => r.key === conversationRowKey('hyd-0'))!.value;
        expect(JSON.parse(onDisk)).to.deep.equal(JSON.parse(JSON.stringify(hydrated)));
    });

    it('recovers the latest streamed state after two consecutive crashes', async () => {
        const base = makeLargeConversation('twice-1', 64 * 1024, 10);
        seedV2([base]);
        let store = await restoreStore();

        const streamTicks = async (target: DeltaTestStore, from: number, to: number): Promise<QaapAgentConversation> => {
            let current = target.conversations.peek('twice-1')!;
            for (let tick = from; tick <= to; tick++) {
                current = {
                    ...current,
                    status: 'streaming',
                    updatedAt: 9000 + tick,
                    messages: [
                        ...current.messages.filter(m => m.id !== 'twice-a'),
                        { id: 'twice-a', role: 'agent', content: `tick ${tick}: ${'y'.repeat(tick * 50)}`, createdAt: 9000 },
                    ],
                };
                target.conversations.set('twice-1', current);
                await target.persist();
            }
            return current;
        };
        const recoveredOnDisk = (): unknown => loadConversationRow(
            new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE }),
            'twice-1',
        );

        const afterFirst = await streamTicks(store, 1, 3);
        // Every sidecar names the exact conv:<id> row it was computed from.
        const deltaRow = rawV2Rows(databasePath).find(r => r.key === conversationDeltaRowKey('twice-1'))!.value;
        const convRow = rawV2Rows(databasePath).find(r => r.key === conversationRowKey('twice-1'))!.value;
        expect(JSON.parse(deltaRow).baseHash).to.equal(hashConversationRow(convRow));
        simulateCrash(store);
        expect(recoveredOnDisk()).to.deep.equal(JSON.parse(JSON.stringify(afterFirst)));

        store = await restoreStore();
        const afterSecond = await streamTicks(store, 4, 6);
        simulateCrash(store);
        expect(recoveredOnDisk()).to.deep.equal(JSON.parse(JSON.stringify(afterSecond)));

        store = await restoreStore();
        expect(store.conversations.peek('twice-1')!.messages.find(m => m.id === 'twice-a')!.content).to.equal(afterSecond.messages.at(-1)!.content);
        expect(rawV2Rows(databasePath).filter(r => r.key.startsWith('delta:'))).to.deep.equal([]);
    });

    it('an in-place edit of a stored message during streaming reaches disk at settle and on clean shutdown, not per tick', async () => {
        const base = makeLargeConversation('edit-1', 64 * 1024, 10);
        seedV2([base]);
        const store = await restoreStore();
        const cur = store.conversations.peek('edit-1')!;
        store.conversations.set('edit-1', {
            ...cur,
            status: 'streaming',
            updatedAt: 9500,
            messages: [...cur.messages, { id: 'edit-a', role: 'agent', content: 'stream', createdAt: 9500 }],
        });
        await store.persist();
        expect(hasActiveConversationDelta(store, 'edit-1')).to.equal(true);

        // The delta compares stored messages by reference: an edit in place to a shared message is not in the sidecar.
        (store.conversations.peek('edit-1')!.messages[0] as { content: string }).content = 'edited in place while streaming';
        store.conversations.set('edit-1', { ...store.conversations.peek('edit-1')!, updatedAt: 9501 });
        await store.persist();
        const tickDelta = rawV2Rows(databasePath).find(r => r.key === conversationDeltaRowKey('edit-1'))!.value;
        expect(JSON.parse(tickDelta).updatedMessages ?? []).to.deep.equal([]);
        expect(JSON.parse(rawV2Rows(databasePath).find(r => r.key === conversationRowKey('edit-1'))!.value).messages[0].content)
            .to.not.equal('edited in place while streaming');

        // Settling compacts the whole row, so the edit reaches conv:<id>.
        store.conversations.set('edit-1', { ...store.conversations.peek('edit-1')!, status: 'idle', updatedAt: 9502 });
        await store.persist();
        expect(JSON.parse(rawV2Rows(databasePath).find(r => r.key === conversationRowKey('edit-1'))!.value).messages[0].content)
            .to.equal('edited in place while streaming');

        // The same on a clean shutdown while a turn is still streaming.
        store.conversations.set('edit-1', { ...store.conversations.peek('edit-1')!, status: 'streaming', updatedAt: 9503 });
        await store.persist();
        (store.conversations.peek('edit-1')!.messages[0] as { content: string }).content = 'edited before clean shutdown';
        store.onStop();
        expect(JSON.parse(rawV2Rows(databasePath).find(r => r.key === conversationRowKey('edit-1'))!.value).messages[0].content)
            .to.equal('edited before clean shutdown');
        expect(rawV2Rows(databasePath).some(r => r.key === conversationDeltaRowKey('edit-1'))).to.equal(false);
    });
});
