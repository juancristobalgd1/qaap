// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { CliContribution, CliManager } from '@theia/core/lib/node/cli';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { QaapWriterLockTiming } from './qaap-writer-lock-timing';

/** Exit code (EX_TEMPFAIL) used when the writer lock cannot be taken. The updater treats it as "roll back". */
export const QAAP_WRITER_LOCK_EXIT_CODE = 75;

const DEFAULT_TIMEOUT_SEC = 300;
const WAIT_LOG_INTERVAL_MS = 10_000;
/** The lock fd is handed to `flock` as fd 3 of the child. */
const FLOCK_FD = 3;

/**
 * Pre-warmed handoff gate. A new backend loads all of its modules first and then blocks here, before any
 * contribution is resolved (so no store is opened, no timer started and no port bound), until the previous
 * backend releases the single-writer lock by exiting. The lock is a `flock(2)` on an open file description that
 * Node keeps for the whole process lifetime; it is released only when the process dies.
 *
 * Inert unless `QAAP_WRITER_LOCK_FILE` is set, so desktop, dev and tenant backends are unaffected.
 */
@injectable()
export class QaapWriterLockCliManager extends CliManager {

    /** Held for the life of the process; never closed, because closing it would release the lock. */
    protected lockFd: number | undefined;

    constructor(@inject(ContributionProvider) @named(CliContribution)
    contributionsProvider: ContributionProvider<CliContribution>) {
        super(contributionsProvider);
    }

    override async initializeCli<T>(argv: string[], postSetArguments: () => Promise<void>, defaultCommand: () => Promise<void>): Promise<void> {
        await this.acquireWriterLock();
        return super.initializeCli(argv, postSetArguments, defaultCommand);
    }

    protected async acquireWriterLock(): Promise<void> {
        const file = process.env.QAAP_WRITER_LOCK_FILE;
        if (!file) {
            return;
        }
        const timeoutSec = this.lockTimeoutSec();
        const started = Date.now();
        let fd: number;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            // 'a+' = O_CREAT without truncation; the file is never unlinked so every contender locks the same inode.
            fd = fs.openSync(file, 'a+');
        } catch (error) {
            this.fail(`cannot open ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
        this.lockFd = fd;
        this.log(`waiting for ${file}`);
        const ticker = setInterval(() => this.log(`waiting for ${file}`), this.waitLogIntervalMs());
        let outcome: { code: number | null; error?: NodeJS.ErrnoException };
        try {
            outcome = await this.runFlock(timeoutSec, fd);
        } finally {
            clearInterval(ticker);
        }
        if (outcome.error) {
            this.fail(outcome.error.code === 'ENOENT'
                ? 'the flock binary is not on PATH (install util-linux); refusing to start without the lock'
                : `flock failed to start: ${outcome.error.message}`);
        }
        if (outcome.code !== 0) {
            this.fail(`could not acquire ${file} within ${timeoutSec}s (flock exit ${outcome.code})`);
        }
        QaapWriterLockTiming.markAcquired();
        this.log(`acquired after ${Date.now() - started} ms`);
    }

    /** Runs `flock -x -w <timeout> 3` on the shared open file description and resolves once it exits. */
    protected runFlock(timeoutSec: number, fd: number): Promise<{ code: number | null; error?: NodeJS.ErrnoException }> {
        return new Promise(resolve => {
            let settled = false;
            const settle = (result: { code: number | null; error?: NodeJS.ErrnoException }): void => {
                if (!settled) {
                    settled = true;
                    resolve(result);
                }
            };
            // Resolve the binary ourselves against the current PATH instead of leaving it to libuv: libuv may fall back
            // to a default search path when PATH has no match, so a missing flock would not reliably fail (seen on Node 24).
            const flock = this.resolveFlock();
            if (!flock) {
                settle({ code: null, error: Object.assign(new Error('spawn flock ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException });
                return;
            }
            try {
                const child = childProcess.spawn(flock, ['-x', '-w', String(timeoutSec), String(FLOCK_FD)], {
                    stdio: ['ignore', 'inherit', 'inherit', fd]
                });
                child.once('error', error => settle({ code: null, error }));
                child.once('close', code => settle({ code }));
            } catch (error) {
                settle({ code: null, error: error as NodeJS.ErrnoException });
            }
        });
    }

    /** Absolute path of the first executable `flock` found in the current `PATH`, or `undefined`. Relative and empty entries are ignored. */
    protected resolveFlock(): string | undefined {
        for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
            if (!dir || !path.isAbsolute(dir)) {
                continue;
            }
            const candidate = path.join(dir, 'flock');
            try {
                if (fs.statSync(candidate).isFile()) {
                    fs.accessSync(candidate, fs.constants.X_OK);
                    return candidate;
                }
            } catch { /* not here */ }
        }
        return undefined;
    }

    protected lockTimeoutSec(): number {
        const raw = Number(process.env.QAAP_WRITER_LOCK_TIMEOUT_SEC);
        return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_SEC;
    }

    protected waitLogIntervalMs(): number {
        return WAIT_LOG_INTERVAL_MS;
    }

    /** Plain console: the Theia logger is not bound this early in the boot. */
    protected log(message: string): void {
        console.info(`[qaap-writer-lock] ${message}`);
    }

    protected fail(message: string): never {
        console.error(`[qaap-writer-lock] ${message}`);
        return this.exit(QAAP_WRITER_LOCK_EXIT_CODE);
    }

    protected exit(code: number): never {
        return process.exit(code);
    }
}
