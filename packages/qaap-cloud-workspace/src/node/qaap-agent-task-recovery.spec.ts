// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentStorageUnavailableError } from './qaap-agent-storage-unavailable-error';
import * as taskStore from './qaap-agent-task-store';

class RecoveryRunner extends QaapAgentTaskRunner {
    recover(): Promise<void> { return this.restoreFromDisk(); }
    save(): Promise<void> { return this.persist(); }
    state(): string { return this.recoveryState; }
    drain(): void { this.drainQueuedTasks(); }
}

describe('Qaap task storage recovery gate', () => {
    let dir: string;
    let previousSqlitePath: string | undefined;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-task-recovery-spec-'));
        previousSqlitePath = process.env.QAAP_SQLITE_STORE_PATH;
        process.env.QAAP_SQLITE_STORE_PATH = path.join(dir, 'index.sqlite');
    });

    afterEach(() => {
        sinon.restore();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        if (previousSqlitePath === undefined) {
            delete process.env.QAAP_SQLITE_STORE_PATH;
        } else {
            process.env.QAAP_SQLITE_STORE_PATH = previousSqlitePath;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('finishes orphan running tasks on restart without reporting success', async () => {
        const runner = Object.create(RecoveryRunner.prototype) as RecoveryRunner;
        const tasks = new Map();
        Object.assign(runner, { tasks, queuedCreateRequests: new Map(), persist: async () => undefined, drainQueuedTasks: () => undefined });
        sinon.stub(fsp, 'readFile').resolves(JSON.stringify({ version: 2, tasks: [{ id: 'orphan', cwd: '/repo', command: 'wait', state: 'running', createdAt: 1 }] }));
        await runner.recover();
        expect(tasks.get('orphan').state).to.equal('interrupted');
        expect(tasks.get('orphan').finishedAt).to.be.a('number');
    });

    it('reports a runtime write failure, pauses admission and recovers after a successful save', async () => {
        const runner = Object.create(RecoveryRunner.prototype) as RecoveryRunner;
        Object.assign(runner, { tasks: new Map(), queuedCreateRequests: new Map(), recoveryState: 'ready' });
        const flush = sinon.stub(taskStore, 'flushTaskStoreDelta');
        flush.onFirstCall().throws(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
        flush.onSecondCall().returns({ upsertedTasks: 0, deletedTasks: 0, prunedTasks: 0, metaWritten: false, bytesWritten: 0 });
        sinon.stub(console, 'warn');
        const count = sinon.stub(runner as unknown as { countRunningTasks(): number }, 'countRunningTasks').returns(0);
        Object.assign(runner, { maxConcurrentAgents: () => 1 });
        await runner.save();
        expect(runner.storageHealth()).to.deep.equal({ ready: false, recovery: 'ready', writeFailed: true });
        expect(() => runner.create({ cwd: '/repo', command: 'work' })).to.throw(QaapAgentStorageUnavailableError);
        runner.drain();
        expect(count.called).to.equal(false);
        expect(await runner.retryStorage()).to.deep.equal({ ready: true, recovery: 'ready', writeFailed: false });
        expect(count.called).to.equal(true);
    });

    it('retries a failed write on its own so admission reopens without another caller', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        const runner = Object.create(RecoveryRunner.prototype) as RecoveryRunner;
        Object.assign(runner, { tasks: new Map(), queuedCreateRequests: new Map(), recoveryState: 'ready' });
        const flush = sinon.stub(taskStore, 'flushTaskStoreDelta');
        flush.onFirstCall().throws(Object.assign(new Error('temp exists'), { code: 'EEXIST' }));
        flush.onSecondCall().returns({ upsertedTasks: 0, deletedTasks: 0, prunedTasks: 0, metaWritten: false, bytesWritten: 0 });
        const warn = sinon.stub(console, 'warn');
        sinon.stub(runner as unknown as { countRunningTasks(): number }, 'countRunningTasks').returns(0);
        Object.assign(runner, { maxConcurrentAgents: () => 1 });
        await runner.save();
        expect(runner.storageHealth().writeFailed).to.equal(true);
        expect(String(warn.firstCall.args[0])).to.contain('temp exists');
        await clock.tickAsync(5_000);
        await runner.persistChain;
        expect(flush.callCount).to.equal(2);
        expect(runner.storageHealth()).to.deep.equal({ ready: true, recovery: 'ready', writeFailed: false });
    });

    it('blocks creation and writes after corrupt or unreadable storage', async () => {
        for (const failure of ['invalid JSON', Object.assign(new Error('Denied'), { code: 'EACCES' })]) {
            const runner = Object.create(RecoveryRunner.prototype) as RecoveryRunner;
            Object.assign(runner, { tasks: new Map(), queuedCreateRequests: new Map() });
            const read = sinon.stub(fsp, 'readFile');
            if (typeof failure === 'string') { read.resolves(failure); } else { read.rejects(failure); }
            const flush = sinon.spy(taskStore, 'flushTaskStoreDelta');
            sinon.stub(console, 'warn');
            await runner.recover();
            expect(runner.state()).to.equal('failed');
            expect(() => runner.create({ cwd: '/repo', command: 'work' })).to.throw(QaapAgentStorageUnavailableError);
            await runner.save();
            expect(flush.called).to.equal(false);
            sinon.restore();
        }
    });

    it('blocks creation while disk recovery is pending and allows a first installation', async () => {
        const runner = Object.create(RecoveryRunner.prototype) as RecoveryRunner;
        let rejectRead!: (error: Error) => void;
        sinon.stub(fsp, 'readFile').returns(new Promise((_resolve, reject) => { rejectRead = reject; }));
        const recovery = runner.recover();
        expect(runner.state()).to.equal('loading');
        expect(() => runner.create({ cwd: '/repo', command: 'work' })).to.throw(QaapAgentStorageUnavailableError);
        rejectRead(Object.assign(new Error('Missing'), { code: 'ENOENT' }));
        await recovery;
        expect(runner.state()).to.equal('ready');
    });

    it('restores valid storage before allowing persistence and queue draining', async () => {
        const runner = Object.create(RecoveryRunner.prototype) as RecoveryRunner;
        const calls: string[] = [];
        Object.assign(runner, {
            tasks: new Map(), queuedCreateRequests: new Map(),
            persist: async () => { calls.push(runner.state()); },
            drainQueuedTasks: () => { calls.push('drain'); }
        });
        sinon.stub(fsp, 'readFile').resolves(JSON.stringify({ version: 2, tasks: [], queuedRequests: {} }));
        await runner.recover();
        expect(calls).to.deep.equal(['ready', 'drain']);
    });
});
