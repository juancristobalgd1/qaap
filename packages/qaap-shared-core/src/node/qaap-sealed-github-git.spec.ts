// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSealedGithubGit, type QaapSealedGitRunOptions } from './qaap-sealed-github-git';

/** Test seam: the protected scratch and run helpers. */
class SpecSealedGit extends QaapSealedGithubGit {
    createScratchForTest(prefix: string): Promise<string> {
        return this.createScratch(prefix);
    }

    fallbackRootForTest: string | undefined;

    protected override fallbackScratchRoot(): string {
        return this.fallbackRootForTest ?? super.fallbackScratchRoot();
    }

    runGitForTest(args: string[], options: QaapSealedGitRunOptions): Promise<string> {
        return this.runGit(args, { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }, options);
    }
}

/** A file handle whose first write waits for {@link release}; records the bytes written. */
function gatedHandle(): { handle: fs.promises.FileHandle; release: () => void; bytes: () => number } {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    let bytes = 0;
    const handle = {
        write: async (chunk: Buffer) => {
            await gate;
            bytes += chunk.length;
            return { bytesWritten: chunk.length, buffer: chunk };
        },
    } as unknown as fs.promises.FileHandle;
    return { handle, release: () => release(), bytes: () => bytes };
}

describe('qaap-sealed-github-git scratch and output limits (R3-5)', function (): void {
    this.timeout(30_000);
    const saved = {
        QAAP_SEALED_GIT_SCRATCH_ROOT: process.env.QAAP_SEALED_GIT_SCRATCH_ROOT,
        QAAP_TENANT_BACKEND_MODE: process.env.QAAP_TENANT_BACKEND_MODE,
        QAAP_TENANT_CONFIG_ROOT: process.env.QAAP_TENANT_CONFIG_ROOT,
        QAAP_REPOS_ROOT: process.env.QAAP_REPOS_ROOT,
    };
    let base: string;

    beforeEach(() => {
        base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sealed-spec-')));
        process.env.QAAP_SEALED_GIT_SCRATCH_ROOT = path.join(base, 'scratch');
    });

    afterEach(() => {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('works in the configured scratch root on the volume, not in the backend tmpdir', async () => {
        const scratch = await new SpecSealedGit().createScratchForTest('qaap-fetch-');
        expect(path.dirname(scratch)).to.equal(path.join(base, 'scratch'));
        if (process.platform !== 'win32') {
            expect(fs.statSync(path.join(base, 'scratch')).mode & 0o777).to.equal(0o700);
        }
    });

    it('uses the tenant config mount in a tenant backend, whose /workspace is read-only', async () => {
        delete process.env.QAAP_SEALED_GIT_SCRATCH_ROOT;
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(base, 'tenant-config');
        process.env.QAAP_REPOS_ROOT = path.join(base, 'workspace', 'repos');
        const scratch = await new SpecSealedGit().createScratchForTest('qaap-push-');
        expect(path.dirname(scratch)).to.equal(path.join(base, 'tenant-config', 'sealed-git'));
    });

    it('falls back to the private tmpdir root when the derived volume root cannot be created', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        delete process.env.QAAP_SEALED_GIT_SCRATCH_ROOT;
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        // `{volume}/.qaap` cannot be created: `{volume}` is a regular file, like a missing/read-only parent.
        fs.writeFileSync(path.join(base, 'volume'), '');
        process.env.QAAP_REPOS_ROOT = path.join(base, 'volume', 'repos');
        const git = new SpecSealedGit();
        git.fallbackRootForTest = path.join(base, 'fallback');
        let error: unknown;
        try {
            await git.createScratchForTest('qaap-push-');
        } catch (caught) {
            error = caught;
        }
        // ENOTDIR is not a read-only/missing parent: it still fails loudly.
        expect(String(error)).to.match(/ENOTDIR/);

        fs.rmSync(path.join(base, 'volume'));
        fs.mkdirSync(path.join(base, 'volume'), { mode: 0o500 });
        try {
            const scratch = await git.createScratchForTest('qaap-push-');
            if (process.getuid?.() !== 0) {
                expect(path.dirname(scratch)).to.equal(path.join(base, 'fallback'));
            }
        } finally {
            fs.chmodSync(path.join(base, 'volume'), 0o700);
        }
    });

    it('refuses a scratch root that is a symlink or open to other uids', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.mkdirSync(path.join(base, 'elsewhere'));
        fs.symlinkSync(path.join(base, 'elsewhere'), path.join(base, 'scratch'));
        let error: unknown;
        try {
            await new SpecSealedGit().createScratchForTest('qaap-fetch-');
        } catch (caught) {
            error = caught;
        }
        expect(String(error)).to.match(/private \(0700\) directory/);

        fs.unlinkSync(path.join(base, 'scratch'));
        fs.mkdirSync(path.join(base, 'scratch'), { mode: 0o777 });
        fs.chmodSync(path.join(base, 'scratch'), 0o777);
        error = undefined;
        try {
            await new SpecSealedGit().createScratchForTest('qaap-fetch-');
        } catch (caught) {
            error = caught;
        }
        expect(String(error)).to.match(/private \(0700\) directory/);
    });

    it('removes scratch directories a crashed backend left, and nothing else', async () => {
        const root = path.join(base, 'scratch');
        fs.mkdirSync(root, { mode: 0o700 });
        const hourAndAHalfAgo = new Date(Date.now() - 90 * 60 * 1000);
        for (const name of ['qaap-fetch-old', 'qaap-push-old', 'unrelated-old']) {
            fs.mkdirSync(path.join(root, name));
            fs.utimesSync(path.join(root, name), hourAndAHalfAgo, hourAndAHalfAgo);
        }
        fs.mkdirSync(path.join(root, 'qaap-fetch-running'));

        await new SpecSealedGit().createScratchForTest('qaap-push-');
        const left = fs.readdirSync(root).filter(name => !/^qaap-push-(?!old)/.test(name)).sort();
        expect(left).to.deep.equal(['qaap-fetch-running', 'unrelated-old']);
    });

    describe('streamed output', () => {
        let repo: string;
        let blob: string;

        beforeEach(() => {
            repo = path.join(base, 'repo.git');
            execFileSync('git', ['init', '--bare', '--quiet', repo]);
            const file = path.join(base, 'big.bin');
            fs.writeFileSync(file, crypto.randomBytes(2 * 1024 * 1024));
            blob = execFileSync('git', ['--git-dir', repo, 'hash-object', '-w', file], { encoding: 'utf8' }).trim();
        });

        it('pauses git stdout until each chunk is written, so a slow volume never buffers the output', async () => {
            // A shell alias writes 2 MiB, then marks that it got to the end. With the first write held,
            // a paused stdout fills the pipe and blocks the writer before the mark.
            const big = path.join(base, 'big.bin').split(path.sep).join('/');
            const done = path.join(base, 'done').split(path.sep).join('/');
            const output = gatedHandle();
            const running = new SpecSealedGit().runGitForTest(['-c', `alias.spill=!cat '${big}' && touch '${done}'`, 'spill'], { stdoutHandle: output.handle });
            await new Promise(resolve => setTimeout(resolve, 1000));
            const ranAhead = fs.existsSync(done);
            output.release();
            await running;
            expect(ranAhead).to.equal(false);
            expect(output.bytes()).to.equal(2 * 1024 * 1024);
            expect(fs.existsSync(done)).to.equal(true);
        });

        it('fails once the streamed output passes maxBytes', async () => {
            const output = gatedHandle();
            output.release();
            let error: unknown;
            try {
                await new SpecSealedGit().runGitForTest(['--git-dir', repo, 'cat-file', 'blob', blob], { stdoutHandle: output.handle, maxBytes: 256 * 1024 });
            } catch (caught) {
                error = caught;
            }
            expect(String(error)).to.match(/262144-byte limit/);
            expect(output.bytes()).to.be.at.most(256 * 1024);
        });
    });

    describe('directory watch guards', () => {
        it('prevents overlapping directorySize walks and combines watchDirectory inside budgetDirectory', async () => {
            const root = path.join(base, 'scratch');
            const watchDir = path.join(root, 'qaap-fetch-one');
            const otherDir = path.join(root, 'qaap-fetch-two');
            fs.mkdirSync(watchDir, { recursive: true });
            fs.mkdirSync(otherDir, { recursive: true });
            fs.writeFileSync(path.join(watchDir, 'a.bin'), Buffer.alloc(100));
            fs.writeFileSync(path.join(otherDir, 'b.bin'), Buffer.alloc(200));

            let releaseWalk: (() => void) | undefined;
            const gate = new Promise<void>(resolve => { releaseWalk = resolve; });
            let active = 0;
            let maxActive = 0;
            let directorySizeCalls = 0;
            let directorySizesCalls = 0;

            class WatchedSealedGit extends SpecSealedGit {
                protected override watchIntervalMs(): number { return 15; }
                protected override scratchBudgetBytes(): number { return 10_000; }
                protected override async directorySize(directory: string): Promise<number> {
                    directorySizeCalls++;
                    return super.directorySize(directory);
                }
                protected override async directorySizes(directory: string, subtree: string): Promise<{ total: number; subtree: number }> {
                    directorySizesCalls++;
                    active++;
                    maxActive = Math.max(maxActive, active);
                    const result = await super.directorySizes(directory, subtree);
                    await gate;
                    active--;
                    return result;
                }
            }

            const git = new WatchedSealedGit();
            const running = git.runGitForTest(
                ['-c', 'alias.wait=!sleep 0.2', 'wait'],
                { watchDirectory: watchDir, budgetDirectory: root, maxBytes: 1_000 },
            );
            await new Promise(resolve => setTimeout(resolve, 65));
            releaseWalk?.();
            await running;

            expect(directorySizeCalls, 'should not perform double walk via directorySize').to.equal(0);
            expect(directorySizesCalls).to.be.greaterThan(0);
            expect(maxActive, 'must never overlap directorySizes walks').to.equal(1);
        });

        it('enforces maxBytes on watchDirectory independently from budgetDirectory total', async () => {
            const root = path.join(base, 'scratch');
            const watchDir = path.join(root, 'qaap-fetch-one');
            const otherDir = path.join(root, 'qaap-fetch-two');
            fs.mkdirSync(watchDir, { recursive: true });
            fs.mkdirSync(otherDir, { recursive: true });
            fs.writeFileSync(path.join(watchDir, 'a.bin'), Buffer.alloc(100));
            fs.writeFileSync(path.join(otherDir, 'b.bin'), Buffer.alloc(500));

            class FastWatchSealedGit extends SpecSealedGit {
                protected override watchIntervalMs(): number { return 15; }
                protected override scratchBudgetBytes(): number { return 1_000; }
            }

            // Combined size is 600 (> maxBytes 400), but watchDir is only 100 (<= 400) and total <= budget 1000.
            await new FastWatchSealedGit().runGitForTest(
                ['-c', 'alias.wait=!sleep 0.08', 'wait'],
                { watchDirectory: watchDir, budgetDirectory: root, maxBytes: 400 },
            );

            // Now exceed budget on total scratch root while watchDir stays under maxBytes.
            fs.writeFileSync(path.join(otherDir, 'c.bin'), Buffer.alloc(600));
            let error: unknown;
            try {
                await new FastWatchSealedGit().runGitForTest(
                    ['-c', 'alias.wait=!sleep 0.5', 'wait'],
                    { watchDirectory: watchDir, budgetDirectory: root, maxBytes: 400 },
                );
            } catch (caught) {
                error = caught;
            }
            expect(String(error)).to.match(/1000-byte budget/);
        });
    });
});
