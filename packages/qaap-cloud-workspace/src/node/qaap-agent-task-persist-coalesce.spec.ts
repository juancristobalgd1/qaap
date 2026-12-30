// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { persistExtracted } from './qaap-agent-task-runner-tool-pills2';
import * as taskStore from './qaap-agent-task-store';

interface WrittenIndex {
    readonly tasks: ReadonlyArray<{ readonly id: string; readonly title?: string }>;
}

function makeTask(id: string, createdAt: number, overrides?: Partial<QaapAgentTask>): QaapAgentTask {
    return {
        id,
        cwd: '/workspace/demo',
        command: `cmd-${id}`,
        title: `Title ${id}`,
        state: 'completed',
        createdAt,
        ...overrides,
    };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>(resolvePromise => { resolve = resolvePromise; });
    return { promise, resolve };
}

interface TestContext {
    readonly ctx: QaapAgentTaskRunnerContext;
    /** Replaces t-1 in the live task map, as the runner does when a task changes. */
    readonly setTitle: (title: string) => void;
}

function makeContext(recoveryState: string = 'ready'): TestContext {
    const tasks = new Map<string, QaapAgentTask>([['t-1', makeTask('t-1', 1000, { title: 'v1', state: 'running' })]]);
    const ctx = {
        tasks,
        queuedCreateRequests: new Map(),
        recoveryState,
        persistChain: Promise.resolve(),
        storageWriteFailed: false,
        drainQueuedTasks: sinon.stub(),
    } as unknown as QaapAgentTaskRunnerContext;
    const setTitle = (title: string): void => {
        tasks.set('t-1', makeTask('t-1', 1000, { title, state: 'running' }));
    };
    return { ctx, setTitle };
}

/** The title of t-1 in the last index that reached disk. */
function titleOnDisk(written: readonly WrittenIndex[]): string | undefined {
    return written[written.length - 1]?.tasks.find(t => t.id === 't-1')?.title;
}

describe('persistExtracted write ordering, coalescing and failure handling', () => {
    let written: WrittenIndex[];
    let flushStub: sinon.SinonStub;

    beforeEach(() => {
        written = [];
        flushStub = sinon.stub(taskStore, 'flushTaskStoreDelta').callsFake(ctx => {
            written.push({
                tasks: [...ctx.tasks.values()].map(task => ({ id: task.id, title: task.title })),
            });
            return {
                upsertedTasks: ctx.tasks.size,
                deletedTasks: 0,
                prunedTasks: 0,
                metaWritten: false,
                bytesWritten: 0,
            };
        });
    });

    afterEach(() => {
        sinon.restore();
    });

    it('resolves persist() only after a write that includes the state at the moment of the call', async () => {
        const { ctx, setTitle } = makeContext();
        const releasePrevious = deferred();
        ctx.persistChain = releasePrevious.promise;

        const first = persistExtracted(ctx);
        setTitle('v2');
        const second = persistExtracted(ctx);
        expect(second).to.equal(first);
        releasePrevious.resolve();

        await first;
        expect(titleOnDisk(written)).to.equal('v2');

        setTitle('v3');
        await persistExtracted(ctx);
        expect(titleOnDisk(written)).to.equal('v3');
        await second;
    });

    it('coalesces a burst of calls behind an active chain into one flush with the latest state', async () => {
        const { ctx, setTitle } = makeContext();
        const releasePrevious = deferred();
        ctx.persistChain = releasePrevious.promise;

        const calls: Promise<void>[] = [];
        for (let step = 2; step <= 10; step++) {
            setTitle(`v${step}`);
            calls.push(persistExtracted(ctx));
        }
        releasePrevious.resolve();
        await Promise.all(calls);

        expect(flushStub.callCount).to.equal(1);
        expect(new Set(calls).size).to.equal(1);
        expect(titleOnDisk(written)).to.equal('v10');
    });

    it('a synchronous burst before the first write starts costs one write', async () => {
        const { ctx, setTitle } = makeContext();
        const calls: Promise<void>[] = [];
        for (let step = 1; step <= 6; step++) {
            setTitle(`v${step}`);
            calls.push(persistExtracted(ctx));
        }
        await Promise.all(calls);
        expect(flushStub.callCount).to.equal(1);
        expect(titleOnDisk(written)).to.equal('v6');
    });

    it('a failed write sets storageWriteFailed and retries on its own; a later success clears it and drains the queue', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        try {
            sinon.stub(console, 'warn');
            const { ctx } = makeContext();
            flushStub.onFirstCall().throws(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));

            await persistExtracted(ctx);
            expect(ctx.storageWriteFailed).to.equal(true);
            expect((ctx.drainQueuedTasks as sinon.SinonStub).called).to.equal(false);

            await clock.tickAsync(5_000);
            await ctx.persistChain;
            expect(flushStub.callCount).to.equal(2);
            expect(ctx.storageWriteFailed).to.equal(false);
            expect((ctx.drainQueuedTasks as sinon.SinonStub).callCount).to.equal(1);
            expect(titleOnDisk(written)).to.equal('v1');
        } finally {
            clock.restore();
        }
    });

    it('writes nothing while recovery is loading or failed', async () => {
        for (const recoveryState of ['loading', 'failed']) {
            const { ctx } = makeContext(recoveryState);
            await persistExtracted(ctx);
        }
        expect(flushStub.called).to.equal(false);
    });
});
