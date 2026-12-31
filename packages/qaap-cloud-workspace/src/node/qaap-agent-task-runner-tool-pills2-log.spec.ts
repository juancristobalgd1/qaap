// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MAX_LOG_BYTES } from './qaap-agent-task-runner-constants';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { appendAndFireOutputExtracted, discardTaskLogWrites, flushTaskLog, pendingTaskLogWriteCount, readLogExtracted } from './qaap-agent-task-runner-tool-pills2';

describe('appendAndFireOutputExtracted (async batched log writer)', function (): void {
    // Real log files written on a slow disk (Windows runners); checks contents, not speed.
    this.timeout(30_000);
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-task-log-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function createCtx(deletedTaskIds?: Set<string>): { ctx: QaapAgentTaskRunnerContext; fired: string[]; logPath: (id: string) => string } {
        const fired: string[] = [];
        const logPath = (id: string): string => path.join(dir, `${id}.log`);
        const ctx = {
            deletedTaskIds,
            logPath,
            fireOutput: (_taskId: string, chunk: unknown) => { fired.push(String(chunk)); },
        } as unknown as QaapAgentTaskRunnerContext;
        return { ctx, fired, logPath };
    }

    it('batches chunks asynchronously in order and flushes before readLogExtracted', async () => {
        const { ctx, fired, logPath } = createCtx();
        for (let i = 0; i < 100; i++) {
            appendAndFireOutputExtracted(ctx, 'task-1', `line-${i}\n`);
        }
        // Live output fires synchronously without waiting for disk I/O.
        expect(fired).to.have.length(100);
        // Log file is written asynchronously after the synchronous loop returns.
        const text = await readLogExtracted(ctx, 'task-1');
        expect(text).to.equal(fired.join(''));
        expect(fs.readFileSync(logPath('task-1'), 'utf8')).to.equal(fired.join(''));
    });

    it('caps total log bytes on disk at MAX_LOG_BYTES even for pre-existing logs', async () => {
        const { ctx, logPath } = createCtx();
        const existing = 'x'.repeat(MAX_LOG_BYTES - 10);
        fs.writeFileSync(logPath('task-cap'), existing, 'utf8');

        appendAndFireOutputExtracted(ctx, 'task-cap', '0123456789');
        appendAndFireOutputExtracted(ctx, 'task-cap', 'OVERFLOW');
        await flushTaskLog(logPath('task-cap'));

        const content = fs.readFileSync(logPath('task-cap'));
        expect(content.length).to.equal(MAX_LOG_BYTES);
        expect(content.subarray(MAX_LOG_BYTES - 10).toString('utf8')).to.equal('0123456789');
    });

    it('drops queued chunks when the task is deleted before flush', async () => {
        const deleted = new Set<string>();
        const { ctx, logPath } = createCtx(deleted);
        appendAndFireOutputExtracted(ctx, 'task-del', 'should-not-persist');
        deleted.add('task-del');
        await flushTaskLog(logPath('task-del'));
        expect(fs.existsSync(logPath('task-del'))).to.equal(false);
    });

    it('does not leak pendingTaskLogWrites entries after MAX_LOG_BYTES is reached', async () => {
        const { ctx, logPath, fired } = createCtx();
        appendAndFireOutputExtracted(ctx, 'task-full', 'a'.repeat(MAX_LOG_BYTES));
        await flushTaskLog(logPath('task-full'));
        expect(pendingTaskLogWriteCount()).to.equal(0);

        appendAndFireOutputExtracted(ctx, 'task-full', 'extra-after-cap-1');
        appendAndFireOutputExtracted(ctx, 'task-full', 'extra-after-cap-2');
        expect(pendingTaskLogWriteCount()).to.equal(0);
        expect(fired).to.have.length(3);
        expect(fs.statSync(logPath('task-full')).size).to.equal(MAX_LOG_BYTES);
    });

    it('does not cache 0 for an uncached pre-existing log when burst fills MAX_LOG_BYTES', async () => {
        const { ctx, logPath } = createCtx();
        const target = logPath('task-preexisting-burst');
        fs.writeFileSync(target, 'PREEXISTING', 'utf8'); // 11 bytes, not yet in trackedTaskLogBytes

        appendAndFireOutputExtracted(ctx, 'task-preexisting-burst', 'a'.repeat(MAX_LOG_BYTES));
        appendAndFireOutputExtracted(ctx, 'task-preexisting-burst', 'OVERFLOW');
        await flushTaskLog(target);

        const content = fs.readFileSync(target);
        expect(content.length).to.equal(MAX_LOG_BYTES);
        expect(content.subarray(0, 11).toString('utf8')).to.equal('PREEXISTING');
    });

    it('does not recreate a deleted log file while a flush is in flight', async () => {
        const deleted = new Set<string>();
        const { ctx, logPath } = createCtx(deleted);
        const target = logPath('task-inflight-delete');

        appendAndFireOutputExtracted(ctx, 'task-inflight-delete', 'first-chunk');
        deleted.add('task-inflight-delete');
        const discarding = discardTaskLogWrites(target).then(() => fs.promises.rm(target, { force: true }));
        await discarding;

        expect(pendingTaskLogWriteCount()).to.equal(0);
        expect(fs.existsSync(target)).to.equal(false);
    });
});
