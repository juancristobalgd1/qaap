// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CliManager } from '@theia/core/lib/node/cli';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { QAAP_WRITER_LOCK_EXIT_CODE, QaapWriterLockCliManager } from './qaap-writer-lock-cli-manager';

class ExitSignal extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`);
    }
}

type FlockOutcome = { code: number | null; error?: NodeJS.ErrnoException };

class TestManager extends QaapWriterLockCliManager {
    readonly logs: string[] = [];
    runFlockCalls = 0;
    fakeFlock: (() => Promise<FlockOutcome>) | undefined;

    constructor() {
        super({ getContributions: () => [] } as unknown as ContributionProvider<never>);
    }

    get heldFd(): number | undefined {
        return this.lockFd;
    }

    protected override log(message: string): void {
        this.logs.push(message);
    }

    protected override waitLogIntervalMs(): number {
        return 50;
    }

    protected override exit(code: number): never {
        throw new ExitSignal(code);
    }

    protected override runFlock(timeoutSec: number, fd: number): Promise<FlockOutcome> {
        this.runFlockCalls++;
        return this.fakeFlock ? this.fakeFlock() : super.runFlock(timeoutSec, fd);
    }
}

const flockAvailable = ((): boolean => {
    try {
        return childProcess.spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;
    } catch {
        return false;
    }
})();
const describeWithFlock = flockAvailable ? describe : describe.skip;
if (!flockAvailable) {
    console.info('[qaap-writer-lock spec] `flock` not found on PATH (e.g. macOS): real-flock tests are skipped; run them on Linux / in Docker.');
}

describe('QaapWriterLockCliManager', () => {
    let tmp: string;
    let lockFile: string;
    let superCalls: number;
    let originalSuper: typeof CliManager.prototype.initializeCli;
    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = ['QAAP_WRITER_LOCK_FILE', 'QAAP_WRITER_LOCK_TIMEOUT_SEC', 'PATH'];
    const managers: TestManager[] = [];

    function create(): TestManager {
        const manager = new TestManager();
        managers.push(manager);
        return manager;
    }

    async function run(manager: TestManager): Promise<void> {
        await manager.initializeCli([], async () => undefined, async () => undefined);
    }

    beforeEach(() => {
        for (const key of envKeys) {
            savedEnv[key] = process.env[key];
        }
        delete process.env.QAAP_WRITER_LOCK_TIMEOUT_SEC;
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-writer-lock-'));
        lockFile = path.join(tmp, 'deploy', 'writer.lock');
        process.env.QAAP_WRITER_LOCK_FILE = lockFile;
        superCalls = 0;
        originalSuper = CliManager.prototype.initializeCli;
        CliManager.prototype.initializeCli = async function (): Promise<void> { superCalls++; };
    });

    afterEach(() => {
        CliManager.prototype.initializeCli = originalSuper;
        for (const key of envKeys) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        for (const manager of managers.splice(0)) {
            if (manager.heldFd !== undefined) {
                try { fs.closeSync(manager.heldFd); } catch { /* already closed */ }
            }
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    describe('without QAAP_WRITER_LOCK_FILE', () => {
        it('is a no-op: delegates to super, spawns nothing and creates no file', async () => {
            delete process.env.QAAP_WRITER_LOCK_FILE;
            const manager = create();
            await run(manager);
            expect(superCalls).to.equal(1);
            expect(manager.runFlockCalls).to.equal(0);
            expect(manager.heldFd).to.equal(undefined);
            expect(manager.logs).to.deep.equal([]);
            expect(fs.existsSync(path.join(tmp, 'deploy'))).to.equal(false);
        });

        it('treats an empty value as unset', async () => {
            process.env.QAAP_WRITER_LOCK_FILE = '';
            const manager = create();
            await run(manager);
            expect(superCalls).to.equal(1);
            expect(manager.runFlockCalls).to.equal(0);
        });
    });

    describe('with a stubbed flock', () => {
        it('creates the directory and file, holds the fd, logs, then calls super after acquiring', async () => {
            const manager = create();
            manager.fakeFlock = async () => {
                expect(superCalls, 'super must not run before the lock is held').to.equal(0);
                return { code: 0 };
            };
            await run(manager);
            expect(fs.existsSync(lockFile)).to.equal(true);
            expect(manager.heldFd).to.be.a('number');
            expect(superCalls).to.equal(1);
            expect(manager.logs[0]).to.equal(`waiting for ${lockFile}`);
            expect(manager.logs[manager.logs.length - 1]).to.match(/^acquired after \d+ ms$/);
        });

        it('logs "waiting" repeatedly while blocked', async () => {
            const manager = create();
            manager.fakeFlock = () => new Promise(resolve => setTimeout(() => resolve({ code: 0 }), 230));
            await run(manager);
            const waiting = manager.logs.filter(line => line.startsWith('waiting for'));
            expect(waiting.length).to.be.greaterThan(2);
        });

        it('exits 75 and never calls super when flock reports a timeout', async () => {
            const manager = create();
            manager.fakeFlock = async () => ({ code: 1 });
            let signal: ExitSignal | undefined;
            try {
                await run(manager);
            } catch (error) {
                signal = error as ExitSignal;
            }
            expect(signal).to.be.instanceOf(ExitSignal);
            expect(signal!.code).to.equal(QAAP_WRITER_LOCK_EXIT_CODE);
            expect(superCalls).to.equal(0);
        });

        it('exits 75 when flock was killed by a signal (null exit code)', async () => {
            const manager = create();
            manager.fakeFlock = async () => ({ code: null });
            let code: number | undefined;
            try {
                await run(manager);
            } catch (error) {
                code = (error as ExitSignal).code;
            }
            expect(code).to.equal(75);
            expect(superCalls).to.equal(0);
        });

        it('exits 75 when the lock file cannot be opened (parent is a file)', async () => {
            const blocker = path.join(tmp, 'blocker');
            fs.writeFileSync(blocker, '');
            process.env.QAAP_WRITER_LOCK_FILE = path.join(blocker, 'writer.lock');
            const manager = create();
            let code: number | undefined;
            try {
                await run(manager);
            } catch (error) {
                code = (error as ExitSignal).code;
            }
            expect(code).to.equal(75);
            expect(manager.runFlockCalls).to.equal(0);
            expect(superCalls).to.equal(0);
        });

        it('uses the default timeout unless QAAP_WRITER_LOCK_TIMEOUT_SEC is a positive number', () => {
            const manager = create() as unknown as { lockTimeoutSec(): number };
            expect(manager.lockTimeoutSec()).to.equal(300);
            process.env.QAAP_WRITER_LOCK_TIMEOUT_SEC = '90';
            expect(manager.lockTimeoutSec()).to.equal(90);
            process.env.QAAP_WRITER_LOCK_TIMEOUT_SEC = 'abc';
            expect(manager.lockTimeoutSec()).to.equal(300);
            process.env.QAAP_WRITER_LOCK_TIMEOUT_SEC = '-5';
            expect(manager.lockTimeoutSec()).to.equal(300);
        });
    });

    describe('flock binary missing', () => {
        async function exitCodeWithPath(value: string): Promise<{ code: number | undefined; manager: TestManager }> {
            process.env.PATH = value;
            const manager = create();
            let code: number | undefined;
            try {
                await run(manager);
            } catch (error) {
                expect(error, `unexpected non-exit failure: ${String(error)}`).to.be.instanceOf(ExitSignal);
                code = (error as ExitSignal).code;
            }
            return { code, manager };
        }

        it('fails closed with exit 75 when the env is set', async () => {
            const emptyBin = path.join(tmp, 'empty-bin');
            fs.mkdirSync(emptyBin);
            const { code, manager } = await exitCodeWithPath(emptyBin);
            expect(code).to.equal(75);
            expect(manager.runFlockCalls).to.equal(1);
            expect(superCalls).to.equal(0);
        });

        it('fails closed when PATH is empty or only has relative entries', async () => {
            for (const value of ['', '.', 'relative/bin', `:${path.delimiter}`]) {
                superCalls = 0;
                const { code } = await exitCodeWithPath(value);
                expect(code, `PATH=${JSON.stringify(value)}`).to.equal(75);
                expect(superCalls).to.equal(0);
            }
        });

        it('does not treat a non-executable or directory named flock as the binary', async () => {
            const bin = path.join(tmp, 'fake-bin');
            fs.mkdirSync(path.join(bin, 'flock'), { recursive: true });
            const { code } = await exitCodeWithPath(bin);
            expect(code).to.equal(75);
        });
    });

    describeWithFlock('with the real flock', function (): void {
        this.timeout(15000);
        const holders: childProcess.ChildProcess[] = [];

        afterEach(() => {
            for (const holder of holders.splice(0)) {
                killGroup(holder);
            }
        });

        /** `flock file cmd` leaves `cmd` holding the lock, so kill the whole process group. */
        function killGroup(holder: childProcess.ChildProcess): void {
            try {
                process.kill(-holder.pid!, 'SIGKILL');
            } catch { /* already gone */ }
        }

        /** Another process holding the lock on its own open file description, as the previous backend would. */
        async function holdLock(seconds: number): Promise<childProcess.ChildProcess> {
            fs.mkdirSync(path.dirname(lockFile), { recursive: true });
            fs.closeSync(fs.openSync(lockFile, 'a+'));
            const holder = childProcess.spawn('flock', ['-x', lockFile, 'sleep', String(seconds)], { stdio: 'ignore', detached: true });
            holders.push(holder);
            // Wait until the holder really owns it: a non-blocking attempt must fail.
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
                if (childProcess.spawnSync('flock', ['-x', '-n', lockFile, 'true']).status !== 0) {
                    return holder;
                }
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            throw new Error('holder did not acquire the lock');
        }

        it('acquires immediately when the lock is free', async () => {
            const manager = create();
            await run(manager);
            expect(superCalls).to.equal(1);
            expect(manager.logs[manager.logs.length - 1]).to.match(/^acquired after \d+ ms$/);
        });

        it('waits while another process holds the lock, then acquires once it is released', async () => {
            const holder = await holdLock(30);
            const manager = create();
            const done = run(manager);
            await new Promise(resolve => setTimeout(resolve, 400));
            expect(superCalls, 'must still be blocked').to.equal(0);
            expect(manager.logs.filter(line => line.startsWith('waiting for')).length).to.be.greaterThan(1);
            const released = Date.now();
            killGroup(holder);
            await done;
            expect(Date.now() - released).to.be.lessThan(3000);
            expect(superCalls).to.equal(1);
            // The lock is now held by this process through the retained fd: nobody else can take it.
            expect(childProcess.spawnSync('flock', ['-x', '-n', lockFile, 'true']).status).to.not.equal(0);
        });

        it('keeps the lock until the fd is closed', async () => {
            const manager = create();
            await run(manager);
            expect(childProcess.spawnSync('flock', ['-x', '-n', lockFile, 'true']).status).to.not.equal(0);
            fs.closeSync(manager.heldFd!);
            expect(childProcess.spawnSync('flock', ['-x', '-n', lockFile, 'true']).status).to.equal(0);
        });

        it('exits 75 when the lock stays held past QAAP_WRITER_LOCK_TIMEOUT_SEC', async () => {
            await holdLock(30);
            process.env.QAAP_WRITER_LOCK_TIMEOUT_SEC = '1';
            const manager = create();
            const started = Date.now();
            let code: number | undefined;
            try {
                await run(manager);
            } catch (error) {
                code = (error as ExitSignal).code;
            }
            expect(code).to.equal(75);
            expect(Date.now() - started).to.be.within(900, 4000);
            expect(superCalls).to.equal(0);
        });
    });
});
