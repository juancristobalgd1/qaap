// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { restorePersistedIndexExtracted } from './qaap-agent-task-runner-render2';
import { appendAndFireOutputExtracted, pendingTaskLogWriteCount } from './qaap-agent-task-runner-tool-pills2';
import {
    QaapAgentTaskSqliteStore,
    flushTaskStoreDelta,
    pruneTerminalTasks,
    resetTaskPersistState,
    restoreTaskStoreFromDisk,
} from './qaap-agent-task-store';

function makeTask(id: string, createdAt: number, overrides?: Partial<QaapAgentTask>): QaapAgentTask {
    return {
        id,
        cwd: '/workspace/demo',
        command: `cmd-${id}`,
        title: `Title ${id}`,
        state: 'completed',
        createdAt,
        finishedAt: createdAt + 1000,
        ...overrides,
    };
}

function makeRunnerCtx(): QaapAgentTaskRunnerContext {
    const ctx = {
        tasks: new Map<string, QaapAgentTask>(),
        queuedCreateRequests: new Map<string, QaapCreateAgentTaskRequest>(),
        clientRequestTaskIds: new Map<string, string>(),
        recoveryState: 'ready' as const,
        persistChain: Promise.resolve(),
        storageWriteFailed: false,
        drainQueuedTasks: sinon.stub(),
    } as unknown as QaapAgentTaskRunnerContext;
    ctx.restorePersistedIndex = (stored: unknown): void => {
        restorePersistedIndexExtracted(ctx, stored);
    };
    return ctx;
}

describe('QaapAgentTaskSqliteStore incremental persistence, migration and pruning', () => {
    let dir: string;
    let dbPath: string;
    let legacyIndexPath: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-task-store-spec-'));
        dbPath = path.join(dir, 'index.sqlite');
        legacyIndexPath = path.join(dir, 'index.json');
    });

    afterEach(() => {
        sinon.restore();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('writes only the single dirty task row on update with 500 tasks', () => {
        const ctx = makeRunnerCtx();
        const options = { databasePath: dbPath, legacyIndexPath, maxTerminalTasks: 1000 };
        for (let i = 0; i < 500; i++) {
            const id = `t-${i}`;
            ctx.tasks.set(id, makeTask(id, 1000 + i));
        }

        const initial = flushTaskStoreDelta(ctx, options);
        expect(initial.upsertedTasks).to.equal(500);
        expect(initial.deletedTasks).to.equal(0);
        expect(initial.metaWritten).to.equal(true);

        // No-op flush writes nothing at all.
        const noop = flushTaskStoreDelta(ctx, options);
        expect(noop.upsertedTasks).to.equal(0);
        expect(noop.deletedTasks).to.equal(0);
        expect(noop.metaWritten).to.equal(false);
        expect(noop.bytesWritten).to.equal(0);

        // Mutating 1 task writes only 1 row and skips meta + the other 499 tasks.
        const store = new QaapAgentTaskSqliteStore(options);
        const applySpy = sinon.spy(store, 'applyDelta');
        // Update directly via flushTaskStoreDelta and inspect returned stats + persisted row.
        const prev = ctx.tasks.get('t-250')!;
        ctx.tasks.set('t-250', { ...prev, title: 'Updated 250' });
        const delta = flushTaskStoreDelta(ctx, options);
        expect(delta.upsertedTasks).to.equal(1);
        expect(delta.deletedTasks).to.equal(0);
        expect(delta.metaWritten).to.equal(false);
        expect(store.getTask('t-250')?.title).to.equal('Updated 250');
        expect(store.getTask('t-249')?.title).to.equal('Title t-249');
        expect(store.countTaskRows()).to.equal(500);
        applySpy.restore();

        // Deleting 1 task removes only that 1 row.
        ctx.tasks.delete('t-10');
        const delDelta = flushTaskStoreDelta(ctx, options);
        expect(delDelta.upsertedTasks).to.equal(0);
        expect(delDelta.deletedTasks).to.equal(1);
        expect(store.getTask('t-10')).to.equal(undefined);
        expect(store.countTaskRows()).to.equal(499);
    });

    it('migrates legacy index.json once, preserves tasks/queuedRequests/recoveryState, and is idempotent on restart', async () => {
        const queuedReq: QaapCreateAgentTaskRequest = {
            cwd: '/workspace/demo',
            prompt: 'continue work',
        };
        const legacyPayload = {
            version: 2,
            tasks: [
                makeTask('done-1', 1000, { state: 'completed' }),
                makeTask('run-1', 2000, { state: 'running', finishedAt: undefined }),
                makeTask('q-1', 3000, { state: 'queued', finishedAt: undefined, queuePosition: 5 }),
                makeTask('q-orphan', 4000, { state: 'queued', finishedAt: undefined }),
            ],
            queuedRequests: {
                'q-1': queuedReq,
            },
        };
        fs.writeFileSync(legacyIndexPath, JSON.stringify(legacyPayload), 'utf8');

        const options = { databasePath: dbPath, legacyIndexPath, maxTerminalTasks: 500 };
        const ctx1 = makeRunnerCtx();
        const firstLoad = await restoreTaskStoreFromDisk(ctx1, options);
        expect(firstLoad.source).to.equal('legacy');
        expect(ctx1.tasks.get('done-1')?.state).to.equal('completed');
        expect(ctx1.tasks.get('run-1')?.state).to.equal('interrupted');
        expect(ctx1.tasks.get('q-1')?.state).to.equal('queued');
        expect(ctx1.tasks.get('q-1')?.queuePosition).to.equal(1);
        expect(ctx1.tasks.get('q-orphan')?.state).to.equal('interrupted');
        expect(ctx1.queuedCreateRequests.get('q-1')).to.deep.equal(queuedReq);
        // Legacy file is preserved for rollback safety.
        expect(fs.existsSync(legacyIndexPath)).to.equal(true);

        const store = new QaapAgentTaskSqliteStore(options);
        expect(store.hasMigration()).to.equal(true);
        expect(store.getMeta()?.recoveryState).to.equal('ready');
        expect(store.getMeta()?.queuedRequests['q-1']).to.deep.equal(queuedReq);

        // Overwrite legacy file with different data: second boot MUST read from SQLite, not re-import.
        fs.writeFileSync(legacyIndexPath, JSON.stringify({
            version: 2,
            tasks: [makeTask('should-not-appear', 9000)],
            queuedRequests: {},
        }), 'utf8');

        const ctx2 = makeRunnerCtx();
        const secondLoad = await restoreTaskStoreFromDisk(ctx2, options);
        expect(secondLoad.source).to.equal('sqlite');
        expect(ctx2.tasks.has('done-1')).to.equal(true);
        expect(ctx2.tasks.has('should-not-appear')).to.equal(false);
        expect(ctx2.queuedCreateRequests.get('q-1')).to.deep.equal(queuedReq);
    });

    it('leaves SQLite unmarked when legacy index.json is corrupt', async () => {
        fs.writeFileSync(legacyIndexPath, '{not valid json', 'utf8');
        const options = { databasePath: dbPath, legacyIndexPath };
        const ctx = makeRunnerCtx();
        let threw = false;
        try {
            await restoreTaskStoreFromDisk(ctx, options);
        } catch {
            threw = true;
        }
        expect(threw).to.equal(true);
        const store = new QaapAgentTaskSqliteStore(options);
        expect(store.hasMigration()).to.equal(false);
        expect(store.countTaskRows()).to.equal(0);
    });

    it('prunes oldest terminal tasks beyond 500 while keeping all 5 active tasks and 500 newest terminal tasks', () => {
        const ctx = makeRunnerCtx();
        const options = { databasePath: dbPath, legacyIndexPath, maxTerminalTasks: 500 };

        for (let i = 0; i < 800; i++) {
            const id = `term-${String(i).padStart(4, '0')}`;
            ctx.tasks.set(id, makeTask(id, 1000 + i * 10, {
                state: i % 3 === 0 ? 'failed' : i % 3 === 1 ? 'cancelled' : 'completed',
                finishedAt: 2000 + i * 10,
            }));
        }
        for (let i = 0; i < 5; i++) {
            const id = `active-${i}`;
            ctx.tasks.set(id, makeTask(id, 100 + i, {
                state: i < 3 ? 'running' : 'queued',
                finishedAt: undefined,
            }));
        }

        const stats = flushTaskStoreDelta(ctx, options);
        expect(stats.prunedTasks).to.equal(300);
        expect(ctx.tasks.size).to.equal(505);

        for (let i = 0; i < 5; i++) {
            expect(ctx.tasks.has(`active-${i}`)).to.equal(true);
        }
        for (let i = 0; i < 300; i++) {
            expect(ctx.tasks.has(`term-${String(i).padStart(4, '0')}`)).to.equal(false);
        }
        for (let i = 300; i < 800; i++) {
            expect(ctx.tasks.has(`term-${String(i).padStart(4, '0')}`)).to.equal(true);
        }

        const store = new QaapAgentTaskSqliteStore(options);
        expect(store.countTaskRows()).to.equal(505);
    });

    it('never prunes active tasks, their ancestors, or their descendants (even with cycles)', () => {
        const ctx = makeRunnerCtx();
        // Oldest terminal tasks linked to an active task.
        ctx.tasks.set('old-parent', makeTask('old-parent', 1, { finishedAt: 1 }));
        ctx.tasks.set('active-mid', makeTask('active-mid', 2, { state: 'running', finishedAt: undefined, parentId: 'old-parent' }));
        ctx.tasks.set('old-child', makeTask('old-child', 3, { finishedAt: 3, parentId: 'active-mid' }));
        ctx.tasks.set('old-grandchild', makeTask('old-grandchild', 4, { finishedAt: 4, parentId: 'old-child' }));
        // Cyclic unrelated terminal tasks.
        ctx.tasks.set('cycle-a', makeTask('cycle-a', 5, { finishedAt: 5, parentId: 'cycle-b' }));
        ctx.tasks.set('cycle-b', makeTask('cycle-b', 6, { finishedAt: 6, parentId: 'cycle-a' }));
        // Newer unrelated terminal tasks.
        ctx.tasks.set('recent-1', makeTask('recent-1', 100, { finishedAt: 100 }));
        ctx.tasks.set('recent-2', makeTask('recent-2', 200, { finishedAt: 200 }));

        const pruned = pruneTerminalTasks(ctx, 4);
        // Total terminal = 7; limit = 4 -> prune 3 oldest unprotected (cycle-a, cycle-b, recent-1).
        expect(pruned).to.deep.equal(['cycle-a', 'cycle-b', 'recent-1']);
        expect(ctx.tasks.has('old-parent')).to.equal(true);
        expect(ctx.tasks.has('active-mid')).to.equal(true);
        expect(ctx.tasks.has('old-child')).to.equal(true);
        expect(ctx.tasks.has('old-grandchild')).to.equal(true);
        expect(ctx.tasks.has('recent-2')).to.equal(true);
    });

    it('keeps dirty delta intact when a flush fails so the retry persists it', () => {
        const ctx = makeRunnerCtx();
        const options = { databasePath: dbPath, legacyIndexPath, maxTerminalTasks: 500 };
        ctx.tasks.set('t-1', makeTask('t-1', 1000, { title: 'initial' }));
        flushTaskStoreDelta(ctx, options);

        ctx.tasks.set('t-1', makeTask('t-1', 1000, { title: 'updated' }));
        const applyStub = sinon.stub(QaapAgentTaskSqliteStore.prototype, 'applyDelta').throws(new Error('SQLITE_FULL'));
        expect(() => flushTaskStoreDelta(ctx, options)).to.throw('SQLITE_FULL');
        applyStub.restore();

        // Next flush must still detect t-1 as dirty and write it.
        const retry = flushTaskStoreDelta(ctx, options);
        expect(retry.upsertedTasks).to.equal(1);
        const store = new QaapAgentTaskSqliteStore(options);
        expect(store.getTask('t-1')?.title).to.equal('updated');

        resetTaskPersistState(ctx);
    });

    it('protects terminal siblings of an active leaf even when leaf is visited before active root', () => {
        const ctx = makeRunnerCtx();
        // Adverse insertion order: active leaf BEFORE active root.
        // Upward walk from active-leaf visits completed-intermediate and running-root first;
        // downward walk from running-root must still descend through completed-intermediate
        // to protect completed-sibling.
        ctx.tasks.set('active-leaf', makeTask('active-leaf', 10, { state: 'running', finishedAt: undefined, parentId: 'completed-intermediate' }));
        ctx.tasks.set('completed-sibling', makeTask('completed-sibling', 1, { finishedAt: 1, parentId: 'completed-intermediate' }));
        ctx.tasks.set('completed-intermediate', makeTask('completed-intermediate', 2, { finishedAt: 2, parentId: 'running-root' }));
        ctx.tasks.set('running-root', makeTask('running-root', 3, { state: 'running', finishedAt: undefined }));
        ctx.tasks.set('unrelated-old', makeTask('unrelated-old', 4, { finishedAt: 4 }));
        ctx.tasks.set('unrelated-new', makeTask('unrelated-new', 100, { finishedAt: 100 }));

        const pruned = pruneTerminalTasks(ctx, 2);
        // Total terminal = 4; protected = completed-intermediate + completed-sibling;
        // eligible = unrelated-old (ts=4), unrelated-new (ts=100) -> prune both unrelated tasks.
        expect(pruned).to.deep.equal(['unrelated-old', 'unrelated-new']);
        expect(ctx.tasks.has('completed-sibling')).to.equal(true);
        expect(ctx.tasks.has('completed-intermediate')).to.equal(true);
        expect(ctx.tasks.has('active-leaf')).to.equal(true);
        expect(ctx.tasks.has('running-root')).to.equal(true);
    });

    it('deletes log files of pruned tasks and retains log files of kept tasks after commit', async () => {
        const logsDir = path.join(dir, 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const ctx = makeRunnerCtx();
        ctx.logPath = (id: string, ownerLogin?: string): string => path.join(logsDir, `${ownerLogin ?? 'shared'}-${id}.log`);

        ctx.tasks.set('old-1', makeTask('old-1', 100, { finishedAt: 100, ownerLogin: 'alice' }));
        ctx.tasks.set('old-2', makeTask('old-2', 200, { finishedAt: 200, ownerLogin: 'bob' }));
        ctx.tasks.set('keep-1', makeTask('keep-1', 300, { finishedAt: 300, ownerLogin: 'alice' }));
        ctx.tasks.set('active-1', makeTask('active-1', 50, { state: 'running', finishedAt: undefined, ownerLogin: 'bob' }));

        for (const task of ctx.tasks.values()) {
            fs.writeFileSync(ctx.logPath(task.id, task.ownerLogin), `log for ${task.id}`, 'utf8');
        }

        const options = { databasePath: dbPath, legacyIndexPath, maxTerminalTasks: 1 };
        const stats = flushTaskStoreDelta(ctx, options);
        expect(stats.prunedTasks).to.equal(2);

        // Wait briefly for best-effort async unlink calls to finish.
        await new Promise<void>(resolve => { setTimeout(resolve, 50); });

        expect(fs.existsSync(ctx.logPath('old-1', 'alice'))).to.equal(false);
        expect(fs.existsSync(ctx.logPath('old-2', 'bob'))).to.equal(false);
        expect(fs.existsSync(ctx.logPath('keep-1', 'alice'))).to.equal(true);
        expect(fs.existsSync(ctx.logPath('active-1', 'bob'))).to.equal(true);
    });

    it('does not recreate a pruned task log while its log write is still pending', async () => {
        const logsDir = path.join(dir, 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const ctx = makeRunnerCtx();
        ctx.logPath = (id: string, ownerLogin?: string): string => path.join(logsDir, `${ownerLogin ?? 'shared'}-${id}.log`);
        ctx.fireOutput = (): void => undefined;

        ctx.tasks.set('old-pending', makeTask('old-pending', 100, { finishedAt: 100, ownerLogin: 'alice' }));
        ctx.tasks.set('keep-pending', makeTask('keep-pending', 300, { finishedAt: 300, ownerLogin: 'alice' }));

        // Queue a log chunk that has not reached disk yet, then prune the task it belongs to.
        appendAndFireOutputExtracted(ctx, 'old-pending', 'queued-chunk', 'alice');

        const options = { databasePath: dbPath, legacyIndexPath, maxTerminalTasks: 1 };
        const stats = flushTaskStoreDelta(ctx, options);
        expect(stats.prunedTasks).to.equal(1);

        // Let the queued write and the best-effort unlink settle.
        await new Promise<void>(resolve => { setTimeout(resolve, 50); });

        expect(fs.existsSync(ctx.logPath('old-pending', 'alice'))).to.equal(false);
        expect(pendingTaskLogWriteCount()).to.equal(0);
    });
});
