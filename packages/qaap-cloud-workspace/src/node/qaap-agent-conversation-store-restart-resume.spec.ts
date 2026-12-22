// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QAAP_CONVERSATION_LEGACY_NAMESPACE, QAAP_CONVERSATION_ROWS_NAMESPACE } from './qaap-agent-conversation-store-rows';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';

/** Records create()/cancel() instead of spawning real processes or touching ~/.qaap/agent-tasks. */
class TestTaskRunner extends QaapAgentTaskRunner {
    readonly created: QaapCreateAgentTaskRequest[] = [];
    throwOnCreate = false;
    seq = 0;

    override create(request: QaapCreateAgentTaskRequest, _ownerLogin?: string): QaapAgentTask {
        if (this.throwOnCreate) {
            throw new Error('cwd gone');
        }
        this.created.push(request);
        return { id: `resumed-task-${++this.seq}`, agentId: 'qaiq' } as unknown as QaapAgentTask;
    }

    override cancel(): QaapAgentTask | undefined {
        return undefined;
    }

    override list(): QaapAgentTask[] {
        return [];
    }

    public override async persist(): Promise<void> {
        /* no-op */
    }
}

class TestConversationStore extends QaapAgentConversationStore {
    persistCount = 0;

    override async persist(): Promise<void> {
        this.persistCount++;
    }

    override async restoreFromDisk(): Promise<void> {
        /* tests seed conversations directly */
    }

    override startTurnWatchdog(): void {
        /* tests drive the sweep explicitly */
    }

    // Isolate the resume logic (counter, guards, persist-before-spawn, task wiring) from the details
    // of request reconstruction, which pulls in services not wired in a unit test.
    override buildTaskCreateRequest(conv: QaapAgentConversation): QaapCreateAgentTaskRequest {
        return { cwd: conv.cwd, prompt: 'resumed', agent: conv.agentId } as unknown as QaapCreateAgentTaskRequest;
    }

    configureForTest(taskRunner: QaapAgentTaskRunner): void {
        (this as unknown as { sseBatcher: QaapAgentConversationSseBatcher }).sseBatcher =
            new QaapAgentConversationSseBatcher(() => { /* ignore SSE */ });
        (this as unknown as { taskRunner: QaapAgentTaskRunner }).taskRunner = taskRunner;
    }

    seed(conv: QaapAgentConversation): void {
        (this as unknown as { conversations: Map<string, QaapAgentConversation> }).conversations.set(conv.id, conv);
    }

    resume(id: string, nowMs: number): Promise<boolean> {
        return (this as unknown as { maybeAutoResumeInterruptedTurn: (c: string, n: number) => Promise<boolean> })
            .maybeAutoResumeInterruptedTurn(id, nowMs);
    }

    sweepReset(nowMs: number): boolean {
        return (this as unknown as { sweepZombieStreamingTurns: (n: number, o: { resetSurvivorsToIdle: boolean }) => boolean })
            .sweepZombieStreamingTurns(nowMs, { resetSurvivorsToIdle: true });
    }
}

function streamingConversation(id: string, streamingSinceMs: number, overrides?: Partial<QaapAgentConversation>): QaapAgentConversation {
    return {
        id,
        cwd: '/tmp/project',
        agentId: 'qaiq',
        title: 'Interrupted turn',
        status: 'streaming',
        interactionModeId: 'agent',
        createdAt: streamingSinceMs,
        updatedAt: streamingSinceMs,
        messages: [
            { id: `${id}-u1`, role: 'user', content: 'do the thing', createdAt: streamingSinceMs, taskId: `${id}-task`, turnAgentId: 'qaiq' },
            { id: `${id}-a1`, role: 'agent', content: 'working…', createdAt: streamingSinceMs + 1000, runUserMessageId: `${id}-u1` },
        ],
        ...overrides,
    };
}

describe('QaapAgentConversationStore restart auto-resume', () => {
    const ENV = ['QAAP_AUTO_RESUME_TURNS', 'QAAP_MAX_RESTART_RESUMES'] as const;
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => ENV.forEach(k => { saved[k] = process.env[k]; delete process.env[k]; }));
    afterEach(() => ENV.forEach(k => { if (saved[k] === undefined) { delete process.env[k]; } else { process.env[k] = saved[k]; } }));

    it('auto-resumes an interrupted turn: spawns a new task and increments the persisted counter', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        store.seed(streamingConversation('c1', now - 3 * 60 * 1000));

        const handled = await store.resume('c1', now);

        expect(handled).to.be.true;
        expect(runner.created).to.have.length(1);
        const conv = store.get('c1')!;
        expect(conv.status).to.equal('streaming');
        const user = conv.messages.find(m => m.role === 'user')!;
        expect(user.restartResumeCount).to.equal(1);
        expect(user.taskId).to.equal('resumed-task-1'); // re-linked to the fresh task
        // The orphaned partial agent output is dropped so the re-run starts clean.
        expect(conv.messages.some(m => m.role === 'agent')).to.be.false;
    });

    it('stops resuming once the persisted per-turn budget is exhausted (bounded OOM loop)', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        // Default QAAP_MAX_RESTART_RESUMES = 2 → a turn already resumed twice must not resume again.
        store.seed(streamingConversation('c2', now - 3 * 60 * 1000, {
            messages: [
                { id: 'c2-u1', role: 'user', content: 'do it', createdAt: now - 3 * 60 * 1000, taskId: 'c2-task', turnAgentId: 'qaiq', restartResumeCount: 2 },
                { id: 'c2-a1', role: 'agent', content: 'working…', createdAt: now - 3 * 60 * 1000 + 1000, runUserMessageId: 'c2-u1' },
            ],
        }));

        const handled = await store.resume('c2', now);

        expect(handled).to.be.false;
        expect(runner.created).to.have.length(0);
    });

    it('does not relaunch a turn already past the absolute cap; the startup sweep records the cap reason', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        store.seed(streamingConversation('over-cap', now - 4 * 60 * 60 * 1000)); // 4 h > default 180 min

        const handled = await store.resume('over-cap', now);

        expect(handled).to.be.false;
        expect(runner.created).to.have.length(0);
        expect(store.sweepReset(now)).to.be.true;
        const agentMessage = store.get('over-cap')!.messages.find(m => m.role === 'agent')!;
        expect(agentMessage.error).to.match(/^Timed out at the 180-minute task limit\./);
    });

    it('does NOT auto-resume a turn paused on a human decision (request-approval)', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        store.seed(streamingConversation('c3', now - 3 * 60 * 1000, { approvalPolicyId: 'request-approval' }));

        const handled = await store.resume('c3', now);

        expect(handled).to.be.false;
        expect(runner.created).to.have.length(0);
    });

    // Note: QAAP_AUTO_RESUME_TURNS (default ON) and QAAP_MAX_RESTART_RESUMES are read once at module
    // load (same pattern as QAAP_AGENT_AUTO_CONTINUE), so the backend picks them up at process start;
    // they can't be toggled mid-test after import, so there is no runtime-override spec here.

    it('persists the counter BEFORE spawning, and degrades to interrupted if the spawn fails', async () => {
        const runner = new TestTaskRunner();
        runner.throwOnCreate = true;
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        store.seed(streamingConversation('c5', now - 3 * 60 * 1000));

        const handled = await store.resume('c5', now);

        expect(handled).to.be.true; // handled (as interrupted) — the sweep must not double-handle it
        const conv = store.get('c5')!;
        expect(conv.status).to.equal('failed');
        // Counter reached disk before the failed spawn, so this turn won't be auto-retried again.
        const user = conv.messages.find(m => m.role === 'user')!;
        expect(user.restartResumeCount).to.equal(1);
        expect(store.persistCount).to.be.greaterThan(0);
    });

    it('sweep does not re-interrupt a turn that was just auto-resumed (live task guard)', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        store.seed(streamingConversation('c6', now - 3 * 60 * 1000));

        await store.resume('c6', now);
        store.sweepReset(now);

        // Resumed turn has a live task → left running, not interrupted.
        expect(store.get('c6')!.status).to.equal('streaming');
    });

    it('waits for the task runner to finish its own startup restore before resuming', async () => {
        // The runner restores its index asynchronously and refuses create() while 'loading'.
        // Resuming first used to fail every interrupted turn with "The backend restarted…".
        let finishRecovery: () => void = () => undefined;
        class RecoveringTaskRunner extends TestTaskRunner {
            recovered = false;
            override whenRecovered(): Promise<void> {
                return new Promise(resolve => {
                    finishRecovery = () => {
                        this.recovered = true;
                        resolve();
                    };
                });
            }
            override create(request: QaapCreateAgentTaskRequest, ownerLogin?: string): QaapAgentTask {
                if (!this.recovered) {
                    throw new Error('storage unavailable');
                }
                return super.create(request, ownerLogin);
            }
        }
        const now = Date.now();
        const persisted = streamingConversation('c7', now - 60 * 1000);
        // A real database in a temporary directory; never touches ~/.qaap.
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-restart-resume-'));
        const databasePath = path.join(directory, 'index.sqlite');
        const legacyStore = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_LEGACY_NAMESPACE });
        legacyStore.set('conversations', [persisted]);
        const rowsStore = new QaapSqliteStore({ databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
        class DiskBackedStore extends TestConversationStore {
            override async restoreFromDisk(): Promise<void> {
                return QaapAgentConversationStore.prototype.restoreFromDisk.call(this);
            }
            override getSqliteStore(): ReturnType<QaapAgentConversationStore['getSqliteStore']> {
                return legacyStore;
            }
            override getSqliteStoreV2(): ReturnType<QaapAgentConversationStore['getSqliteStoreV2']> {
                return rowsStore;
            }
            override isTurnGraphEnabled(): boolean {
                return false;
            }
        }
        const runner = new RecoveringTaskRunner();
        const store = new DiskBackedStore();
        store.configureForTest(runner);
        try {
            const restoring = store.restoreFromDisk();
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(runner.created).to.have.length(0);
            finishRecovery();
            await restoring;

            expect(runner.created).to.have.length(1);
            expect(store.get('c7')!.status).to.equal('streaming');
        } finally {
            // Always release the handles: on Windows an open SQLite file makes rmSync fail with EBUSY.
            store.onStop();
            QaapSqliteConnectionRegistry.shared.closeUnder(directory);
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});

describe('QaapAgentConversationStore restart recovery keeps conversation order', () => {
    const ENV = ['QAAP_AUTO_RESUME_TURNS', 'QAAP_MAX_RESTART_RESUMES'] as const;
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => ENV.forEach(k => { saved[k] = process.env[k]; delete process.env[k]; }));
    afterEach(() => ENV.forEach(k => { if (saved[k] === undefined) { delete process.env[k]; } else { process.env[k] = saved[k]; } }));

    it('auto-resume leaves updatedAt on the last real activity', async () => {
        const store = new TestConversationStore();
        store.configureForTest(new TestTaskRunner());
        const now = Date.now();
        const lastActivity = now - 3 * 60 * 1000;
        store.seed(streamingConversation('r1', lastActivity));

        await store.resume('r1', now);

        expect(store.get('r1')!.updatedAt).to.equal(lastActivity);
        expect(store.get('r1')!.interruptedAt).to.be.undefined;
    });

    it('startup sweep that interrupts a turn records interruptedAt and keeps updatedAt', () => {
        const store = new TestConversationStore();
        store.configureForTest(new TestTaskRunner());
        const now = Date.now();
        const lastActivity = now - 3 * 60 * 1000;
        store.seed(streamingConversation('r2', lastActivity));

        expect(store.sweepReset(now)).to.be.true;

        const conv = store.get('r2')!;
        expect(conv.status).to.equal('failed');
        expect(conv.updatedAt).to.equal(lastActivity);
        expect(conv.interruptedAt).to.equal(now);
    });

    it('a turn force-stopped for the absolute cap during the startup sweep keeps updatedAt', () => {
        const store = new TestConversationStore();
        store.configureForTest(new TestTaskRunner());
        const now = Date.now();
        const lastActivity = now - 4 * 60 * 60 * 1000;
        store.seed(streamingConversation('r3', lastActivity));

        expect(store.sweepReset(now)).to.be.true;

        expect(store.get('r3')!.updatedAt).to.equal(lastActivity);
    });

    it('a restart does not reorder the sidebar: the recovered conversation keeps its place', () => {
        const store = new TestConversationStore();
        store.configureForTest(new TestTaskRunner());
        const now = Date.now();
        store.seed(streamingConversation('old-streaming', now - 10 * 60 * 1000));
        store.seed(streamingConversation('newer-idle', now - 2 * 60 * 60 * 1000, { status: 'idle' }));
        const before = store.list(undefined).map(summary => summary.id);

        store.sweepReset(now);

        expect(store.list(undefined).map(summary => summary.id)).to.deep.equal(before);
        expect(before).to.deep.equal(['old-streaming', 'newer-idle']);
    });
});

describe('tenant copy of a task the computer runs (live view)', () => {
    it('is not resumed when the store loads it again: its status stays idle, so no turn restarts in the cloud', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        const now = Date.now();
        store.seed({
            ...streamingConversation('c1', now - 60_000),
            status: 'idle',
            handoff: { state: 'local', epoch: 2, live: { running: true, title: 'Task', updatedAt: now, seq: 4, at: now } },
        } as QaapAgentConversation);

        const handled = await store.resume('c1', now);

        expect(handled).to.not.be.true;
        expect(runner.created).to.have.length(0);
        expect(store.get('c1')!.status).to.equal('idle');
    });
});
