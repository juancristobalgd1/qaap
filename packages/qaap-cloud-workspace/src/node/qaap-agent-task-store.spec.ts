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
import {
    QaapAgentTaskSqliteStore,
    flushTaskStoreDelta,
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

describe('QaapAgentTaskSqliteStore incremental persistence, migration and pruning', function (): void {
    // Real SQLite and 1,200 small log files on a slow disk (Windows runners); checks contents, not speed.
    this.timeout(30_000);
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
        const options = { databasePath: dbPath, legacyIndexPath };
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

        const options = { databasePath: dbPath, legacyIndexPath };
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

    it('keeps dirty delta intact when a flush fails so the retry persists it', () => {
        const ctx = makeRunnerCtx();
        const options = { databasePath: dbPath, legacyIndexPath };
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

    it('keeps all 1200 finished tasks and their logs across legacy import, restart and flush', async () => {
        const logsDir = path.join(dir, 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const ctx = makeRunnerCtx();
        ctx.logPath = (id: string, ownerLogin?: string): string => path.join(logsDir, `${ownerLogin ?? 'shared'}-${id}.log`);

        const tasks: QaapAgentTask[] = [];
        for (let i = 0; i < 1200; i++) {
            const id = `finished-${String(i).padStart(4, '0')}`;
            tasks.push(makeTask(id, 1000 + i, { state: i % 2 === 0 ? 'completed' : 'failed', finishedAt: 2000 + i, ownerLogin: 'alice' }));
        }
        fs.writeFileSync(legacyIndexPath, JSON.stringify({ version: 2, tasks, queuedRequests: {} }), 'utf8');
        for (const task of tasks) {
            fs.writeFileSync(ctx.logPath(task.id, task.ownerLogin), `log for ${task.id}`, 'utf8');
        }

        const options = { databasePath: dbPath, legacyIndexPath };
        const firstLoad = await restoreTaskStoreFromDisk(ctx, options);
        expect(firstLoad.source).to.equal('legacy');
        expect(firstLoad.taskCount).to.equal(1200);
        flushTaskStoreDelta(ctx, options);

        // Restart: a fresh runner context must read all 1200 rows back from SQLite and flush them again.
        const restarted = makeRunnerCtx();
        restarted.logPath = ctx.logPath;
        const secondLoad = await restoreTaskStoreFromDisk(restarted, options);
        expect(secondLoad.source).to.equal('sqlite');
        expect(secondLoad.taskCount).to.equal(1200);
        const restartFlush = flushTaskStoreDelta(restarted, options);
        expect(restartFlush.deletedTasks).to.equal(0);

        // Let any best-effort file work settle before checking the disk.
        await new Promise<void>(resolve => { setTimeout(resolve, 50); });

        const store = new QaapAgentTaskSqliteStore(options);
        expect(store.countTaskRows()).to.equal(1200);
        for (const task of tasks) {
            expect(fs.existsSync(ctx.logPath(task.id, task.ownerLogin))).to.equal(true);
        }
    });
});
