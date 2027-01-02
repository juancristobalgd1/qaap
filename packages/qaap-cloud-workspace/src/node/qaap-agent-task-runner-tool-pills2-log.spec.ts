// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MAX_LOG_BYTES, STORE_FILE_MODE } from './qaap-agent-task-runner-constants';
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

    it('preserves existing log prefix and appends in order on transient stat failures', async () => {
        const { ctx, logPath } = createCtx();
        const fspMutable = fs.promises as { stat: typeof fs.promises.stat };
        const origStat = fspMutable.stat;
        try {
            for (const code of ['EIO', 'EACCES', 'EMFILE', 'ENOENT'] as const) {
                const taskId = `task-stat-${code}`;
                const target = logPath(taskId);
                const prefix = `existing-prefix-${code}\n`;
                fs.writeFileSync(target, prefix, 'utf8');

                let injected = 0;
                fspMutable.stat = (async (file: fs.PathLike, ...args: unknown[]) => {
                    if (file === target && injected === 0) {
                        injected++;
                        throw Object.assign(new Error(code), { code });
                    }
                    return (origStat as (...rest: unknown[]) => ReturnType<typeof origStat>).call(fs.promises, file, ...args);
                }) as typeof fs.promises.stat;

                appendAndFireOutputExtracted(ctx, taskId, 'chunk-1\n');
                appendAndFireOutputExtracted(ctx, taskId, 'chunk-2\n');
                await flushTaskLog(target);
                fspMutable.stat = origStat;

                expect(injected, `stat fault should have fired for ${code}`).to.equal(1);
                expect(fs.readFileSync(target, 'utf8'), `prefix preserved for ${code}`).to.equal(`${prefix}chunk-1\nchunk-2\n`);

                appendAndFireOutputExtracted(ctx, taskId, 'chunk-3\n');
                await flushTaskLog(target);
                expect(fs.readFileSync(target, 'utf8'), `follow-up chunk appended for ${code}`).to.equal(`${prefix}chunk-1\nchunk-2\nchunk-3\n`);
            }
        } finally {
            fspMutable.stat = origStat;
        }
    });

    it('strictly enforces MAX_LOG_BYTES across persistent stat failures with multi-byte UTF-8 and subsequent flushes', async () => {
        const { ctx, logPath } = createCtx();
        const target = logPath('task-persistent-stat-cap');
        const prefix = Buffer.alloc(MAX_LOG_BYTES - 3, 'p');
        fs.writeFileSync(target, prefix);

        const fspMutable = fs.promises as { stat: typeof fs.promises.stat };
        const origStat = fspMutable.stat;
        let statFailures = 0;
        fspMutable.stat = (async (file: fs.PathLike, ...args: unknown[]) => {
            if (file === target) {
                statFailures++;
                throw Object.assign(new Error('EIO'), { code: 'EIO' });
            }
            return (origStat as (...rest: unknown[]) => ReturnType<typeof origStat>).call(fs.promises, file, ...args);
        }) as typeof fs.promises.stat;

        try {
            // Flush 1: 2-byte UTF-8 character ('é') leaves 1 byte before MAX_LOG_BYTES.
            const twoByteUtf8 = Buffer.from('é', 'utf8');
            expect(twoByteUtf8.length).to.equal(2);
            appendAndFireOutputExtracted(ctx, 'task-persistent-stat-cap', 'é');
            await flushTaskLog(target);

            const afterFirst = fs.readFileSync(target);
            expect(statFailures).to.equal(1);
            expect(afterFirst.length).to.equal(MAX_LOG_BYTES - 1);
            expect(afterFirst.subarray(0, prefix.length).equals(prefix)).to.equal(true);
            expect(afterFirst.subarray(prefix.length).equals(twoByteUtf8)).to.equal(true);

            // Clear cached byte size so the next flush must re-stat (and hit persistent EIO again).
            await discardTaskLogWrites(target);

            // Flush 2: 3-byte UTF-8 character ('€') + overflow must write only the final 1 byte.
            const threeByteUtf8 = Buffer.from('€', 'utf8');
            expect(threeByteUtf8.length).to.equal(3);
            appendAndFireOutputExtracted(ctx, 'task-persistent-stat-cap', '€overflow');
            await flushTaskLog(target);

            const afterSecond = fs.readFileSync(target);
            expect(statFailures).to.equal(2);
            expect(afterSecond.length).to.equal(MAX_LOG_BYTES);
            expect(afterSecond.subarray(0, prefix.length).equals(prefix)).to.equal(true);
            expect(afterSecond.subarray(prefix.length, prefix.length + 2).equals(twoByteUtf8)).to.equal(true);
            expect(afterSecond[MAX_LOG_BYTES - 1]).to.equal(threeByteUtf8[0]);

            // Flush 3 (uncached and still failing stat): must write 0 bytes and keep existing bytes intact.
            await discardTaskLogWrites(target);
            appendAndFireOutputExtracted(ctx, 'task-persistent-stat-cap', 'after-cap');
            await flushTaskLog(target);

            const afterThird = fs.readFileSync(target);
            expect(statFailures).to.equal(3);
            expect(afterThird.length).to.equal(MAX_LOG_BYTES);
            expect(afterThird.equals(afterSecond)).to.equal(true);
        } finally {
            fspMutable.stat = origStat;
        }
    });

    it('creates a fresh log file with STORE_FILE_MODE permissions', async () => {
        const { ctx, logPath } = createCtx();
        const target = logPath('task-fresh-mode');
        expect(fs.existsSync(target)).to.equal(false);

        appendAndFireOutputExtracted(ctx, 'task-fresh-mode', 'fresh-entry\n');
        await flushTaskLog(target);

        expect(fs.readFileSync(target, 'utf8')).to.equal('fresh-entry\n');
        if (process.platform !== 'win32') {
            expect(fs.statSync(target).mode & 0o777).to.equal(STORE_FILE_MODE);
        }
    });

    it('does not recreate or write the log file when discardTaskLogWrites races with a stat failure', async () => {
        const { ctx, logPath } = createCtx();
        const fspMutable = fs.promises as {
            stat: typeof fs.promises.stat;
            open: typeof fs.promises.open;
        };
        const origStat = fspMutable.stat;
        const origOpen = fspMutable.open;

        try {
            for (const code of ['ENOENT', 'EIO'] as const) {
                const taskId = `task-discard-stat-${code}`;
                const target = logPath(taskId);
                let openCalls = 0;
                let notifyStatStarted!: () => void;
                let releaseStat!: () => void;
                const statStarted = new Promise<void>(resolve => { notifyStatStarted = resolve; });
                const waitForDiscard = new Promise<void>(resolve => { releaseStat = resolve; });

                fspMutable.stat = (async (file: fs.PathLike, ...args: unknown[]) => {
                    if (file === target) {
                        notifyStatStarted();
                        await waitForDiscard;
                        throw Object.assign(new Error(code), { code });
                    }
                    return (origStat as (...rest: unknown[]) => ReturnType<typeof origStat>).call(fs.promises, file, ...args);
                }) as typeof fs.promises.stat;
                fspMutable.open = (async (file: fs.PathLike, ...args: unknown[]) => {
                    if (file === target) {
                        openCalls++;
                    }
                    return (origOpen as (...rest: unknown[]) => ReturnType<typeof origOpen>).call(fs.promises, file, ...args);
                }) as typeof fs.promises.open;

                appendAndFireOutputExtracted(ctx, taskId, 'must-not-resurrect\n');
                const flushing = flushTaskLog(target);
                await statStarted;
                const discarding = discardTaskLogWrites(target);
                releaseStat();
                await Promise.all([flushing, discarding]);

                expect(openCalls, `open should not be called after discard (${code})`).to.equal(0);
                expect(fs.existsSync(target), `file should not exist after discard (${code})`).to.equal(false);
                expect(pendingTaskLogWriteCount()).to.equal(0);
            }
        } finally {
            fspMutable.stat = origStat;
            fspMutable.open = origOpen;
        }
    });
});
