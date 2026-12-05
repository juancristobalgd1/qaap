// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Property-based & invariant verification suite for the Qaap conversation persistence,
 * trace-backfill, legacy-sync, and approval-scan subsystem.
 *
 * Every bug found during the persistence audit is encoded as a deterministic generative property
 * backed by a seeded PRNG (`mulberry32`), so failures are 100% reproducible across CI runs.
 */

import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sinon from 'sinon';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentConversationDTO, QaapAgentMessageDTO, QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    hasActiveQaapTraceWork,
    mergeSegmentTraceEvents,
    resolveQaapTranscriptTrace,
    sanitizeQaapTraceEchoes,
    traceEventsToSegments,
    type QaapTranscriptTraceEventDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import {
    backfillConversationTraceEvents,
    materializeAgentMessageForApi,
    preferTraceFirstAgentMessageStorage,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-backfill';
import {
    agentTurnHasRetryableEmptyOutput,
    agentTurnHasRetryableModelFailure,
    agentTurnHasRetryableQuotaFailure,
    agentTurnHasRetryableToolSupportFailure,
} from '../common/qaap-agent-model-fallback';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapJsonArrayElementSplitter } from './qaap-conversation-legacy-aggregate';
import {
    QAAP_CONVERSATION_HIGH_WATER_ROW_KEY,
    QAAP_CONVERSATION_LEGACY_NAMESPACE,
    QAAP_CONVERSATION_ROWS_NAMESPACE,
    conversationRowKey,
    flushConversationRowsSync,
    hashConversationRow,
    syncConversationRowsWithLegacy,
    writePendingConversationRows,
} from './qaap-agent-conversation-store-rows';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

/** Seeded deterministic PRNG (mulberry32) for reproducible property-based tests. */
function makeRng(seed: number): () => number {
    let state = seed >>> 0;
    return (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const randInt = (rng: () => number, min: number, maxInclusive: number): number =>
    min + Math.floor(rng() * (maxInclusive - min + 1));

const pick = <T>(rng: () => number, items: readonly T[]): T =>
    items[Math.floor(rng() * items.length)];

function randomString(rng: () => number, maxLen = 24): string {
    const alphabet = 'abcXYZ0123 {}[]":\\/\n\t—é🚀';
    const len = randInt(rng, 0, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) {
        out += alphabet[Math.floor(rng() * alphabet.length)];
    }
    return out;
}

function randomTraceEvents(rng: () => number, count: number): QaapTranscriptTraceEventDTO[] {
    const events: QaapTranscriptTraceEventDTO[] = [];
    const lifecycleTexts = [
        'Turn cancelled.',
        'The backend restarted while this turn was in progress, so it was paused.',
        'Stopped automatically after 45 minutes: the turn exceeded the limit.',
    ];
    for (let i = 0; i < count; i++) {
        const kind = randInt(rng, 0, 6);
        if (kind === 0) {
            events.push({
                type: 'assistant_text',
                id: `text-${i}`,
                content: rng() < 0.35 ? pick(rng, lifecycleTexts) : `reply-${i}-${randInt(rng, 0, 9)}`,
                status: rng() < 0.25 ? 'streaming' : 'completed',
            });
        } else if (kind === 1) {
            events.push({
                type: 'thought',
                id: `thought-${i}`,
                content: `thinking-${i}`,
                status: rng() < 0.25 ? 'running' : 'completed',
            });
        } else if (kind === 2) {
            events.push({
                type: 'tool_call',
                id: `tool-${i}`,
                name: pick(rng, ['Read', 'Edit', 'Bash']),
                args: `{"i":${i}}`,
                status: pick(rng, ['pending', 'running', 'completed', 'failed', 'cancelled']),
                result: rng() < 0.5 ? 'ok' : undefined,
            });
        } else if (kind === 3) {
            events.push({
                type: 'run_cancelled',
                id: `cancel-${i}`,
                message: pick(rng, lifecycleTexts),
                startedAt: 1000 + i,
            });
        } else if (kind === 4) {
            const prefix = pick(rng, ['error-', 'notice-', 'closing-report-']);
            const msg = prefix === 'closing-report-' ? 'Blocked — needs your input: confirm' : `err-${i}`;
            events.push({ type: 'error', id: `${prefix}${i}`, message: msg, startedAt: 1000 + i });
            if (rng() < 0.5) {
                events.push({
                    type: 'assistant_text',
                    id: `echo-${i}`,
                    content: prefix === 'notice-' ? msg : `Error: ${msg}`,
                    status: 'completed',
                });
            }
        } else if (kind === 5) {
            events.push({ type: 'checkpoint', id: `cp-${i}`, label: 'cp', commit: 'abc123', capturedAt: 1000 + i });
        } else {
            events.push({ type: 'assistant_text', id: `text-${i}`, content: `normal-${i}`, status: 'completed' });
        }
    }
    return events;
}

function randomSegments(rng: () => number, count: number): QaapAgentMessageSegmentDTO[] {
    const segments: QaapAgentMessageSegmentDTO[] = [];
    for (let i = 0; i < count; i++) {
        const kind = randInt(rng, 0, 2);
        if (kind === 0) {
            segments.push({ type: 'text', content: `seg-text-${i}` });
        } else if (kind === 1) {
            segments.push({ type: 'thinking', content: `seg-think-${i}` });
        } else {
            segments.push({
                type: 'tool',
                toolUseId: `seg-tool-${i}`,
                name: 'Read',
                args: '{}',
                finished: rng() < 0.7,
                result: rng() < 0.5 ? 'ok' : undefined,
            });
        }
    }
    return segments;
}

function makeConversation(id: string, createdAt: number, overrides?: Partial<QaapAgentConversation>): QaapAgentConversation {
    return {
        id,
        cwd: '/tmp/project',
        agentId: 'qaiq',
        title: `Conv ${id}`,
        status: 'idle',
        interactionModeId: 'agent',
        createdAt,
        updatedAt: createdAt,
        messages: [{ id: `${id}-u1`, role: 'user', content: 'hi', createdAt }],
        ...overrides,
    } as QaapAgentConversation;
}

class PropertyTestStore extends QaapAgentConversationStore {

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
        /* no-op */
    }

    override captureGitSha(): string | undefined {
        return undefined;
    }
}

describe('Qaap conversation persistence & trace invariants (property-based)', () => {
    let directory: string;
    let databasePath: string;
    let consoleWarn: sinon.SinonStub;
    let consoleInfo: sinon.SinonStub;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-props-'));
        databasePath = path.join(directory, 'index.sqlite');
        consoleWarn = sinon.stub(console, 'warn');
        consoleInfo = sinon.stub(console, 'info');
    });

    afterEach(() => {
        consoleWarn.restore();
        consoleInfo.restore();
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('P1: backfillConversationTraceEvents is strictly idempotent and yields canonical trace-first storage (200 trials)', () => {
        const rng = makeRng(0x1001);
        for (let trial = 0; trial < 200; trial++) {
            const status = pick(rng, ['idle', 'streaming', 'failed'] as const);
            const msgCount = randInt(rng, 0, 6);
            const messages: QaapAgentMessageDTO[] = [];
            for (let m = 0; m < msgCount; m++) {
                if (rng() < 0.4) {
                    messages.push({ id: `u-${m}`, role: 'user', content: `q-${m}`, createdAt: m });
                } else {
                    const hasTrace = rng() < 0.7;
                    const hasSegs = rng() < 0.6;
                    messages.push({
                        id: `a-${m}`,
                        role: 'agent',
                        content: `ans-${m}`,
                        createdAt: m,
                        ...(hasTrace ? { traceEvents: randomTraceEvents(rng, randInt(rng, 0, 12)) } : {}),
                        ...(hasSegs ? { segments: randomSegments(rng, randInt(rng, 0, 6)) } : {}),
                    });
                }
            }
            const conv: QaapAgentConversationDTO = {
                id: `c-${trial}`,
                cwd: '/tmp/repo',
                agentId: 'qaiq',
                title: 'T',
                status,
                createdAt: 1,
                updatedAt: 2,
                messages,
            };
            const first = backfillConversationTraceEvents(conv);
            const second = backfillConversationTraceEvents(first.conversation);
            expect(second.changed, `trial ${trial} not idempotent`).to.equal(false);
            expect(second.conversation, `trial ${trial} allocated on fixed point`).to.equal(first.conversation);

            const lastAgentIdx = status === 'streaming'
                ? first.conversation.messages.reduce((acc, msg, idx) => msg.role === 'agent' ? idx : acc, -1)
                : -1;
            first.conversation.messages.forEach((msg, idx) => {
                if (msg.role !== 'agent' || idx === lastAgentIdx) {
                    return;
                }
                if (msg.traceEvents?.length) {
                    expect(msg.segments, `trial ${trial} msg ${idx} kept duplicate segments`).to.equal(undefined);
                    expect(hasActiveQaapTraceWork(msg), `trial ${trial} msg ${idx} remained active`).to.equal(false);
                }
            });
        }
    });

    it('P2: sanitizeQaapTraceEchoes + segment round-trip converges in 1 step with zero run_cancelled/error amplification (200 trials)', () => {
        const rng = makeRng(0x2002);
        for (let trial = 0; trial < 200; trial++) {
            const initial = randomTraceEvents(rng, randInt(rng, 1, 25));
            const s1 = sanitizeQaapTraceEchoes(initial);
            const s2 = sanitizeQaapTraceEchoes(s1);
            expect(s2, `trial ${trial} sanitize not idempotent`).to.deep.equal(s1);

            let current = s1;
            const afterFirstRoundTrip = mergeSegmentTraceEvents(current, traceEventsToSegments(current));
            current = afterFirstRoundTrip;
            for (let step = 0; step < 4; step++) {
                const next = mergeSegmentTraceEvents(current, traceEventsToSegments(current));
                expect(next.length, `trial ${trial} step ${step} grew (${current.length} -> ${next.length})`).to.equal(afterFirstRoundTrip.length);
                current = next;
            }
        }
    });

    it('P3: store.get() is a pure read on canonical rows (no 122MB<->70MB ping-pong across restarts)', async () => {
        const rng = makeRng(0x3003);
        const rows = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        rows.withTransaction(() => {
            for (let i = 0; i < 20; i++) {
                const traceEvents = randomTraceEvents(rng, randInt(rng, 3, 15));
                const conv = makeConversation(`c-${i}`, 100 + i, {
                    messages: [
                        { id: `u-${i}`, role: 'user', content: 'go', createdAt: 100 + i },
                        {
                            id: `a-${i}`,
                            role: 'agent',
                            content: 'done',
                            createdAt: 101 + i,
                            traceEvents,
                            // Seed legacy bloated segments as well as run_cancelled echoes.
                            segments: traceEventsToSegments(traceEvents),
                        },
                    ],
                });
                rows.applyRawBatch([[conversationRowKey(conv.id), JSON.stringify(conv)]], []);
            }
            rows.recordMigration(QAAP_CONVERSATION_LEGACY_NAMESPACE);
        });

        // Boot 1: compacts & strips echoes once.
        const boot1 = new PropertyTestStore(databasePath);
        await boot1.restoreFromDisk();
        await boot1.persist();
        const applyBatch = sinon.spy(boot1.getSqliteStoreV2(), 'applyRawBatch');

        // Repeated store.get() calls must return materialized segments to API callers WITHOUT dirtying the store.
        for (let round = 0; round < 3; round++) {
            for (let i = 0; i < 20; i++) {
                const view = boot1.get(`c-${i}`)!;
                expect(view).to.not.equal(undefined);
                const canonical = boot1.conversations.peek(`c-${i}`)!;
                const agentMsg = canonical.messages.find(m => m.role === 'agent')!;
                if (agentMsg.traceEvents?.length) {
                    expect(agentMsg.segments, 'canonical stored row must not re-store derived segments').to.equal(undefined);
                }
                const expectedView = materializeAgentMessageForApi(agentMsg);
                expect(view.messages.find(m => m.role === 'agent')!.segments).to.deep.equal(expectedView.segments);
            }
            expect(boot1.conversations.hasPendingWrites(), `round ${round} dirtied store on get()`).to.equal(false);
            await boot1.persist();
        }
        expect(applyBatch.callCount, 'get() triggered SQLite writes').to.equal(0);
        boot1.onStop();

        // Boot 2: zero rows dirty on restart.
        const boot2 = new PropertyTestStore(databasePath);
        await boot2.restoreFromDisk();
        expect(boot2.conversations.hasPendingWrites(), 'second boot re-dirtied rows').to.equal(false);
        boot2.onStop();
    });

    it('P4: QaapAgentApprovalStore.list() calls conversationStore.get() strictly <= active task count (50 trials)', async () => {
        const rng = makeRng(0x4004);
        for (let trial = 0; trial < 50; trial++) {
            const total = randInt(rng, 1, 30);
            const activeCount = randInt(rng, 0, Math.min(5, total));
            const activeIds = new Set<string>();
            for (let i = 0; i < activeCount; i++) {
                activeIds.add(`c-${i}`);
            }
            const summaries = Array.from({ length: total }, (_, i) => ({ id: `c-${i}`, cwd: '/tmp/project' }));
            let getCalls = 0;
            const approvalStore = new QaapAgentApprovalStore();
            (approvalStore as unknown as Record<string, unknown>).conversationStore = {
                whenReady: async (): Promise<void> => undefined,
                listAllGroupedByCwd: () => [{ cwd: '/tmp/project', conversations: summaries }],
                getActiveTaskIdForConversation: (id: string) => activeIds.has(id) ? `task-${id}` : undefined,
                get: (id: string) => {
                    getCalls++;
                    return makeConversation(id, 1);
                },
            };
            (approvalStore as unknown as Record<string, unknown>).taskRunner = {
                getApprovalChannel: () => 'none',
            };
            (approvalStore as unknown as Record<string, unknown>).auth = {
                ownsWorkspacePath: () => true,
            };

            const list = await approvalStore.list({ authenticated: true } as unknown as Parameters<QaapAgentApprovalStore['list']>[0], undefined);
            expect(list).to.deep.equal([]);
            expect(getCalls, `trial ${trial}: total=${total} active=${activeCount}`).to.equal(activeCount);
        }
    });

    it('P5: QaapTrackedConversationMap preserves all algebraic & lost-update invariants across random schedules (200 trials)', () => {
        const rng = makeRng(0x5005);
        const keyPool = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5'];

        for (let trial = 0; trial < 200; trial++) {
            const map = new QaapTrackedConversationMap();
            const persistedModel = new Map<string, QaapAgentConversation>();
            let version = 1;

            const assertInvariants = (step: number): void => {
                const dirty = (map as unknown as { dirtyIds: Set<string> }).dirtyIds;
                const deleted = (map as unknown as { deletedIds: Set<string> }).deletedIds;
                const reads = (map as unknown as { readIds: Set<string> }).readIds;
                const hashes = (map as unknown as { persistedHashes: Map<string, string> }).persistedHashes;

                for (const id of dirty) {
                    expect(deleted.has(id), `t=${trial} s=${step} dirty∩deleted!=∅ (${id})`).to.equal(false);
                    expect(map.has(id), `t=${trial} s=${step} dirty⊄keys (${id})`).to.equal(true);
                }
                for (const id of reads) {
                    expect(map.has(id), `t=${trial} s=${step} reads⊄keys (${id})`).to.equal(true);
                }
                for (const id of hashes.keys()) {
                    expect(map.has(id), `t=${trial} s=${step} hashes⊄keys (${id})`).to.equal(true);
                }
            };

            for (let step = 0; step < 50; step++) {
                const op = randInt(rng, 0, 7);
                const id = pick(rng, keyPool);
                if (op === 0) {
                    map.set(id, makeConversation(id, version++));
                } else if (op === 1) {
                    const hadBefore = map.hasPendingWrites();
                    const existed = map.has(id);
                    const hadHash = map.persistedHash(id) !== undefined;
                    map.delete(id);
                    if (!existed && !hadHash) {
                        expect(map.hasPendingWrites(), `t=${trial} s=${step} absent delete dirtied map`).to.equal(hadBefore);
                    }
                } else if (op === 2) {
                    map.get(id);
                } else if (op === 3) {
                    const conv = makeConversation(id, version++);
                    const hash = hashConversationRow(JSON.stringify(conv));
                    map.load(id, conv, hash);
                    persistedModel.set(id, conv);
                } else if (op === 4) {
                    map.markDirty(id);
                } else if (op === 5) {
                    // Simulate flush with optional interleaved set() before acknowledge() (lost-update test!).
                    const pending = map.pendingWrites();
                    for (const [k, v] of pending.upserts) {
                        persistedModel.set(k, v);
                    }
                    for (const k of pending.deletes) {
                        persistedModel.delete(k);
                    }
                    let interleavedKey: string | undefined;
                    if (pending.upserts.length > 0 && rng() < 0.4) {
                        interleavedKey = pending.upserts[0][0];
                        map.set(interleavedKey, makeConversation(interleavedKey, version++));
                    }
                    map.acknowledge(pending);
                    for (const [k, v] of pending.upserts) {
                        map.recordPersistedHash(k, hashConversationRow(JSON.stringify(v)), v);
                    }
                    if (interleavedKey !== undefined) {
                        expect(map.pendingWrites().upserts.some(([k]) => k === interleavedKey),
                            `t=${trial} s=${step} acknowledge dropped interleaved update for ${interleavedKey}`).to.equal(true);
                    }
                } else if (op === 6) {
                    for (const readId of map.readSinceLastCheck()) {
                        map.forgetRead(readId);
                    }
                } else {
                    map.clear();
                }
                assertInvariants(step);
            }

            // Final flush must bring persistedModel into exact equality with map.
            const finalPending = map.pendingWrites();
            for (const [k, v] of finalPending.upserts) {
                persistedModel.set(k, v);
            }
            for (const k of finalPending.deletes) {
                persistedModel.delete(k);
            }
            map.acknowledge(finalPending);
            expect(map.hasPendingWrites()).to.equal(false);
            expect([...persistedModel.entries()].sort(([a], [b]) => a.localeCompare(b)))
                .to.deep.equal([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
        }
    });

    it('P6: QaapJsonArrayElementSplitter is chunk-boundary independent and rejects mismatched delimiters (200 trials)', () => {
        const rng = makeRng(0x6006);
        for (let trial = 0; trial < 200; trial++) {
            const count = randInt(rng, 0, 10);
            const items = Array.from({ length: count }, (_, i) => ({
                id: `id-${i}`,
                text: randomString(rng, 30),
                nested: { arr: [i, randomString(rng, 10), { brace: '}[{' }], flag: i % 2 === 0 },
            }));
            const json = `${' '.repeat(randInt(rng, 0, 2))}${JSON.stringify(items)}${'\n'.repeat(randInt(rng, 0, 2))}`;
            const splitter = new QaapJsonArrayElementSplitter();
            const parsed: unknown[] = [];
            let pos = 0;
            while (pos < json.length) {
                // Include empty chunks and 1-char chunks to stress every state transition.
                const step = rng() < 0.15 ? 0 : randInt(rng, 1, Math.max(1, Math.min(12, json.length - pos)));
                const chunk = json.slice(pos, pos + step);
                pos += step;
                for (const raw of splitter.push(chunk)) {
                    parsed.push(JSON.parse(raw));
                }
            }
            splitter.end();
            expect(parsed, `trial ${trial}`).to.deep.equal(items);
        }

        const malformed = ['[{]', '[{"a":[}}]', '[{}]x', '[{},]', '[{"a":"unclosed}]', '{}', '[1]', '[', '[{}}'];
        for (const bad of malformed) {
            expect(() => {
                const splitter = new QaapJsonArrayElementSplitter();
                splitter.push(bad);
                splitter.end();
            }, `should reject ${bad}`).to.throw();
        }
    });

    it('P7: syncConversationRowsWithLegacy preserves last-entry-wins on duplicate ids, union of messages, valid high-water, and idempotence (60 trials)', () => {
        const rng = makeRng(0x7007);
        for (let trial = 0; trial < 60; trial++) {
            const dbFile = path.join(directory, `sync-${trial}.sqlite`);
            const legacy = new QaapSqliteStore({ databasePath: dbFile, namespace: QAAP_CONVERSATION_LEGACY_NAMESPACE });
            const rows = new QaapSqliteStore({ databasePath: dbFile, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });

            // Duplicate id where first entry has HIGHER updatedAt than second: last entry in array must still win.
            const firstDup = makeConversation('dup', 10, { title: 'first-newer', updatedAt: 500 });
            const secondDup = makeConversation('dup', 10, { title: 'second-wins', updatedAt: 100 });
            const missingMsgs = { ...makeConversation('no-msgs', 20), messages: undefined as unknown as QaapAgentConversation['messages'] };
            const extraCount = randInt(rng, 1, 5);
            const extras = Array.from({ length: extraCount }, (_, i) => makeConversation(`e-${i}`, 30 + i, {
                updatedAt: randInt(rng, 100, 900),
                messages: [{ id: `e-${i}-u1`, role: 'user', content: 'u', createdAt: 10 }],
            }));
            const aggregate = [firstDup, ...extras, secondDup, missingMsgs];
            legacy.set('conversations', aggregate);
            // Corrupt high-water entries (NaN/negative/string) mixed with valid ones.
            legacy.applyRawBatch([['worktreeOrdinalHighWater', JSON.stringify({ good: 4, bad: -2, str: 'x', zero: 0 })]], []);

            const firstSync = syncConversationRowsWithLegacy(legacy, rows);
            expect(firstSync.kind).to.equal('imported');
            expect(firstSync.conversations).to.equal(aggregate.length);
            expect(JSON.parse(rows.getRaw(conversationRowKey('dup'))!).title).to.equal('second-wins');
            expect(rows.get(QAAP_CONVERSATION_HIGH_WATER_ROW_KEY)).to.deep.equal({ good: 4 });

            // Idempotent when legacy stamp unchanged.
            const secondSync = syncConversationRowsWithLegacy(legacy, rows);
            expect(secondSync.kind).to.equal('none');
            expect(secondSync.conversations).to.equal(0);
            expect(secondSync.written).to.equal(0);

            // Rollback merge preserves union of messages from both sides even when losing side has unique messages.
            const targetId = 'e-0';
            const v2Copy = JSON.parse(rows.getRaw(conversationRowKey(targetId))!) as QaapAgentConversation;
            const v2Updated: QaapAgentConversation = {
                ...v2Copy,
                updatedAt: 2_000,
                messages: [...v2Copy.messages, { id: 'only-v2', role: 'agent', content: 'v2', createdAt: 20 }],
            };
            rows.applyRawBatch([[conversationRowKey(targetId), JSON.stringify(v2Updated)]], []);
            const legacyUpdated = aggregate.map(c => c.id === targetId
                ? { ...c, updatedAt: 3_000, messages: [...(c.messages ?? []), { id: 'only-legacy', role: 'agent', content: 'leg', createdAt: 15 }] }
                : c);
            legacy.replace([['conversations', legacyUpdated]]);

            const mergedSync = syncConversationRowsWithLegacy(legacy, rows);
            expect(mergedSync.kind).to.equal('merged');
            const mergedConv = JSON.parse(rows.getRaw(conversationRowKey(targetId))!) as QaapAgentConversation;
            expect(mergedConv.messages.map(m => m.id)).to.deep.equal(['e-0-u1', 'only-legacy', 'only-v2']);
            expect(syncConversationRowsWithLegacy(legacy, rows).kind).to.equal('none');
        }
    }).timeout(30_000); // 60 fresh SQLite files with synchronous=FULL: well over mocha's 2 s on Windows runners.

    it('P8: writePendingConversationRows counts read-checked chars and flushConversationRowsSync honors deadline', async () => {
        const rows = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        const conv = makeConversation('a', 1, { title: 'initial' });
        rows.applyRawBatch([[conversationRowKey('a'), JSON.stringify(conv)]], []);
        rows.recordMigration(QAAP_CONVERSATION_LEGACY_NAMESPACE);

        const store = new PropertyTestStore(databasePath);
        await store.restoreFromDisk();

        // In-place mutation via get() (bypasses set()): writePendingConversationRows must report chars > 0.
        (store.conversations.get('a') as { title: string }).title = 'mutated-in-place';
        const stats = writePendingConversationRows(store);
        expect(stats).to.not.equal(undefined);
        expect(stats!.entries).to.equal(1);
        expect(stats!.chars).to.be.greaterThan(20);

        // Zero-budget shutdown flush leaves pending rows intact (never dropped).
        store.conversations.set('b', makeConversation('b', 2));
        const consoleError = sinon.stub(console, 'error');
        try {
            expect(flushConversationRowsSync(store, 0)).to.equal(1);
            expect(store.conversations.hasPendingWrites()).to.equal(true);
        } finally {
            consoleError.restore();
        }
        expect(flushConversationRowsSync(store, 5000)).to.equal(0);
        expect(store.conversations.hasPendingWrites()).to.equal(false);
        store.onStop();
    });

    it('P9: hashConversationRow is deterministic and sensitive to single-character edits anywhere (300 trials)', () => {
        const rng = makeRng(0x9009);
        for (let trial = 0; trial < 300; trial++) {
            const base = `${randomString(rng, 200)}x`;
            expect(hashConversationRow(base)).to.equal(hashConversationRow(base));
            for (const idx of [0, base.length >>> 1, base.length - 1]) {
                const replacement = base[idx] === 'a' ? 'b' : 'a';
                const mutated = `${base.slice(0, idx)}${replacement}${base.slice(idx + 1)}`;
                expect(hashConversationRow(mutated), `trial ${trial} idx ${idx}`).to.not.equal(hashConversationRow(base));
            }
        }
    });

    it('P10: zero-allocation hasActiveQaapTraceWork matches resolveQaapTranscriptTrace specification (300 trials)', () => {
        const rng = makeRng(0xA00A);
        for (let trial = 0; trial < 300; trial++) {
            const msg: QaapAgentMessageDTO = {
                id: `m-${trial}`,
                role: 'agent',
                content: 'x',
                createdAt: 1,
                ...(rng() < 0.6 ? { traceEvents: randomTraceEvents(rng, randInt(rng, 0, 10)) } : {}),
                ...(rng() < 0.6 ? { segments: randomSegments(rng, randInt(rng, 0, 6)) } : {}),
            };
            const reference = resolveQaapTranscriptTrace(msg).events.some(event =>
                (event.type === 'tool_call' && (event.status === 'pending' || event.status === 'running'))
                || (event.type === 'thought' && event.status === 'running')
                || (event.type === 'assistant_text' && event.status === 'streaming'));
            expect(hasActiveQaapTraceWork(msg), `trial ${trial}`).to.equal(reference);
        }
    });

    it('P11: hashConversationRow is lossless across UTF-16 surrogate boundaries and lone surrogates (100 trials)', () => {
        // Exact midpoint-surrogate counterexample:
        expect(hashConversationRow('{"content":"😀","pad":"x"}')).to.not.equal(hashConversationRow('{"content":"🚀","pad":"x"}'));
        expect(hashConversationRow('\uD800')).to.not.equal(hashConversationRow('\uD801'));
        const emojis = ['😀', '🚀', '🔥', '🧪', '🎯', '⚡', '🛠️', '📦'];
        const rng = makeRng(0xB00B);
        for (let trial = 0; trial < 100; trial++) {
            const leftPad = 'a'.repeat(randInt(rng, 0, 20));
            const rightPad = 'b'.repeat(randInt(rng, 0, 20));
            const e1 = pick(rng, emojis);
            const e2 = emojis.find(e => e !== e1 && e.length === e1.length)!;
            expect(hashConversationRow(`${leftPad}${e1}${rightPad}`), `trial ${trial}`)
                .to.not.equal(hashConversationRow(`${leftPad}${e2}${rightPad}`));
        }
    });

    it('P12: rollback sync with duplicate legacy ids merges the final duplicate against pre-sync v2 without discarding v2 data', () => {
        const dbFile = path.join(directory, 'dup-rollback.sqlite');
        const legacy = new QaapSqliteStore({ databasePath: dbFile, namespace: QAAP_CONVERSATION_LEGACY_NAMESPACE });
        const rows = new QaapSqliteStore({ databasePath: dbFile, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });

        const baseDup = makeConversation('dup', 10, { title: 'orig', updatedAt: 100 });
        legacy.set('conversations', [baseDup]);
        expect(syncConversationRowsWithLegacy(legacy, rows).kind).to.equal('imported');

        // v2 advances with newer metadata + a v2-only message.
        const v2Newer = makeConversation('dup', 10, {
            title: 'v2-newer',
            updatedAt: 5_000,
            messages: [
                { id: 'dup-u1', role: 'user', content: 'hi', createdAt: 10 },
                { id: 'v2-only', role: 'agent', content: 'keep me', createdAt: 20 },
            ],
        });
        rows.applyRawBatch([[conversationRowKey('dup'), JSON.stringify(v2Newer)]], []);

        // Earlier build writes an aggregate containing TWO entries for `dup` (neither newer than v2, second has a legacy-only msg).
        const dup1 = makeConversation('dup', 10, { title: 'dup-first', updatedAt: 9_000 });
        const dup2 = makeConversation('dup', 10, {
            title: 'dup-final-older',
            updatedAt: 2_000,
            messages: [
                { id: 'dup-u1', role: 'user', content: 'hi', createdAt: 10 },
                { id: 'leg-only', role: 'agent', content: 'from final dup', createdAt: 15 },
            ],
        });
        legacy.replace([['conversations', [dup1, dup2]]]);

        expect(syncConversationRowsWithLegacy(legacy, rows).kind).to.equal('merged');
        const merged = JSON.parse(rows.getRaw(conversationRowKey('dup'))!) as QaapAgentConversation;
        expect(merged.title, 'v2 newer metadata must survive duplicate legacy rollback').to.equal('v2-newer');
        expect(merged.updatedAt).to.equal(5_000);
        expect(merged.messages.map(m => m.id)).to.deep.equal(['dup-u1', 'leg-only', 'v2-only']);

        // Second case: earlier duplicate differs, final duplicate is unchanged from last observed hash -> v2 stays untouched.
        const v2After = makeConversation('dup', 10, { title: 'v2-edited-again', updatedAt: 6_000, messages: [] });
        rows.applyRawBatch([[conversationRowKey('dup'), JSON.stringify(v2After)]], []);
        legacy.replace([['conversations', [{ ...dup1, title: 'changed-ignored-first' }, dup2]]]);
        expect(syncConversationRowsWithLegacy(legacy, rows).kind).to.equal('merged');
        const afterUnchangedFinal = JSON.parse(rows.getRaw(conversationRowKey('dup'))!) as QaapAgentConversation;
        expect(afterUnchangedFinal).to.deep.equal(v2After);
    });

    it('P13: model-fallback classifiers give identical verdicts on canonical trace-first vs materialized messages (100 trials)', () => {
        // Concrete regression: successful turn ran a tool via traceEvents and answered with tool-call-shaped JSON.
        const toolCallJsonAnswer = '{"name":"Read","arguments":{"file_path":"a.ts"}}';
        const traceWithTool: QaapAgentMessageDTO = {
            id: 'a1',
            role: 'agent',
            content: toolCallJsonAnswer,
            createdAt: 1,
            traceEvents: [
                { type: 'tool_call', id: 't1', name: 'Read', args: '{"file_path":"a.ts"}', status: 'completed', result: 'ok' },
                { type: 'assistant_text', id: 'text-0', content: toolCallJsonAnswer, status: 'completed' },
            ],
        };
        expect(agentTurnHasRetryableToolSupportFailure(preferTraceFirstAgentMessageStorage(traceWithTool))).to.equal(false);
        expect(agentTurnHasRetryableToolSupportFailure(materializeAgentMessageForApi(traceWithTool))).to.equal(false);

        const rng = makeRng(0xC00C);
        for (let trial = 0; trial < 100; trial++) {
            const raw: QaapAgentMessageDTO = {
                id: `a-${trial}`,
                role: 'agent',
                content: rng() < 0.3 ? toolCallJsonAnswer : rng() < 0.5 ? '' : 'normal reply',
                createdAt: 1,
                traceEvents: randomTraceEvents(rng, randInt(rng, 1, 8)),
            };
            const materialized = materializeAgentMessageForApi(raw);
            const canonical = preferTraceFirstAgentMessageStorage(materialized);
            expect(agentTurnHasRetryableToolSupportFailure(canonical), `tool-support trial ${trial}`)
                .to.equal(agentTurnHasRetryableToolSupportFailure(materialized));
            expect(agentTurnHasRetryableEmptyOutput(canonical), `empty trial ${trial}`)
                .to.equal(agentTurnHasRetryableEmptyOutput(materialized));
            expect(agentTurnHasRetryableQuotaFailure(canonical), `quota trial ${trial}`)
                .to.equal(agentTurnHasRetryableQuotaFailure(materialized));
            expect(agentTurnHasRetryableModelFailure(canonical), `model trial ${trial}`)
                .to.equal(agentTurnHasRetryableModelFailure(materialized));
        }
    });
});
