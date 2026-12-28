// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawn } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';

class TenantExecGitReviewEndpoint extends QaapGitReviewEndpoint {
    gitForTest(root: string, args: string[]): Promise<string> {
        return this.git(root, args);
    }

    gitStdinForTest(root: string, args: string[], input: string): Promise<string> {
        return this.gitStdin(root, args, input);
    }

    removeUntrackedPathForTest(root: string, file: string): Promise<void> {
        return this.removeUntrackedPath(root, file);
    }

    removeGitDirFilesForTest(root: string, files: readonly string[]): Promise<void> {
        return this.removeGitDirFiles(root, files);
    }

    resetCommittedPathsForTest(root: string, paths: readonly string[]): Promise<string | undefined> {
        return this.resetCommittedPaths(root, paths);
    }

    runTenantCommandForTest(root: string, file: string, args: readonly string[], timeoutMs: number): Promise<void> {
        return this.runTenantCommand(root, file, args, timeoutMs);
    }

    snapshotTaskTreeForTest(root: string, reuseSnapshot: boolean): Promise<string> {
        return this.snapshotTaskTree(root, reuseSnapshot);
    }

    setDeadlineForTest(deadlineMs: number): void {
        this.taskSnapshotDeadlineMs = deadlineMs;
    }

    setTaskSnapshotForTest(take: (root: string) => Promise<string>, deadlineMs: number): void {
        this.takeTaskSnapshot = take;
        this.taskSnapshotDeadlineMs = deadlineMs;
    }

    setTenantProcessForTest(tenantProcess: unknown): void {
        (this as unknown as { tenantProcess: unknown }).tenantProcess = tenantProcess;
    }
}

/**
 * A per-tenant backend runs as a rootless-container uid 0 without CAP_DAC_OVERRIDE, and the agent uid owns
 * the repository's object directories: review writes must go through the tenant process executor (which
 * drops to the agent uid), not run as the backend process itself.
 */
describe('qaap-git-review-endpoint git execution in a per-tenant backend', function (): void {
    this.timeout(20_000);

    const managedEnv = ['QAAP_TENANT_BACKEND_MODE', 'QAAP_CLOUD_MODE', 'NODE_ENV'] as const;
    let savedEnv: Partial<Record<typeof managedEnv[number], string | undefined>>;
    let repo: string;
    let spawned: Array<{ file: string; args: readonly string[]; cwd: string }>;

    const tenantProcess = {
        spawnArgvPreparedAsync: async (file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ('pipe' | 'ignore')[]; detached?: boolean }) => {
            spawned.push({ file, args, cwd: options.cwd });
            return spawn(file, [...args], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: options.stdio, detached: options.detached });
        },
        resolveProcessEnv: (_cwd: string, base: NodeJS.ProcessEnv) => base,
    };

    beforeEach(() => {
        savedEnv = {};
        for (const key of managedEnv) {
            savedEnv[key] = process.env[key];
        }
        // The tenant backend's real environment: not "hosted" by isQaapHostedEnvironment().
        process.env.QAAP_CLOUD_MODE = 'local';
        process.env.NODE_ENV = 'development';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        spawned = [];
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-review-tenant-exec-'));
        execFileSync('git', ['init', '-q'], { cwd: repo });
    });

    afterEach(() => {
        for (const key of managedEnv) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        fs.rmSync(repo, { recursive: true, force: true });
    });

    it('runs git and git-with-stdin through the tenant executor when QAAP_TENANT_BACKEND_MODE=1', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTenantProcessForTest(tenantProcess);

        await endpoint.gitForTest(repo, ['status', '--porcelain']);
        await endpoint.gitStdinForTest(repo, ['hash-object', '--stdin'], 'probe\n');

        expect(spawned.map(call => call.file)).to.deep.equal(['git', 'git']);
        expect(spawned[0].cwd).to.equal(repo);
        // The hardened flags still apply on the tenant path.
        expect(spawned[0].args).to.include('core.hooksPath=/dev/null');
    });

    it('marks its git and helper commands as short, so a task sandbox answers them without a local process each', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        const marks: unknown[] = [];
        endpoint.setTenantProcessForTest({
            ...tenantProcess,
            spawnArgvPreparedAsync: (file: string, args: readonly string[], options: Parameters<typeof tenantProcess.spawnArgvPreparedAsync>[2] & { shortLived?: boolean }) => {
                marks.push(options.shortLived);
                return tenantProcess.spawnArgvPreparedAsync(file, args, options);
            },
        });
        await endpoint.gitForTest(repo, ['status', '--porcelain']);
        await endpoint.gitStdinForTest(repo, ['hash-object', '--stdin'], 'probe\n');
        await endpoint.runTenantCommandForTest(repo, 'git', ['--version'], 5_000);
        expect(marks).to.deep.equal([true, true, true]);
    });

    it('keeps running git as this process in a plain local backend', async () => {
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTenantProcessForTest(tenantProcess);

        await endpoint.gitForTest(repo, ['status', '--porcelain']);

        expect(spawned).to.deep.equal([]);
    });

    it('fails closed when a per-tenant backend has no tenant executor bound (never runs git as this process)', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();

        let failed = false;
        await endpoint.gitForTest(repo, ['status', '--porcelain']).catch(() => {
            failed = true;
        });
        expect(failed).to.equal(true);
        expect(spawned).to.deep.equal([]);
    });

    it('discards an untracked path, removes temporary index files and resets paths through the tenant executor', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTenantProcessForTest(tenantProcess);
        execFileSync('git', ['-c', 'user.email=spec@qaap.test', '-c', 'user.name=qaap spec', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
        fs.mkdirSync(path.join(repo, 'created'));
        fs.writeFileSync(path.join(repo, 'created', 'a.txt'), 'task\n');
        const tmpIndex = path.join(repo, '.git', 'qaap-ckpt-spec.index');
        fs.writeFileSync(tmpIndex, '');

        await endpoint.removeUntrackedPathForTest(repo, 'created');
        await endpoint.removeGitDirFilesForTest(repo, [tmpIndex, `${tmpIndex}.lock`]);
        expect(await endpoint.resetCommittedPathsForTest(repo, ['created/a.txt'])).to.equal(undefined);

        expect(fs.existsSync(path.join(repo, 'created'))).to.equal(false);
        expect(fs.existsSync(tmpIndex)).to.equal(false);
        expect(spawned.map(call => call.file)).to.deep.equal(['git', 'rm', 'git']);
        expect(spawned[0].args).to.include('clean');
        expect(spawned[2].args).to.include('--pathspec-from-file=-');
    });

    it('kills a tenant helper that never exits and rejects at its timeout', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTenantProcessForTest(tenantProcess);
        const startedAt = Date.now();
        const error = await endpoint.runTenantCommandForTest(repo, 'sleep', ['30'], 200).then(() => undefined, (e: unknown) => e);
        expect((error as Error | undefined)?.message).to.match(/sleep timed out after 1 seconds/);
        expect(Date.now() - startedAt).to.be.lessThan(5_000);
    });

    it('keeps a character that is split between two chunks', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        const split = (stream: string, code: number) => ['-c', `printf 'espa\\303' >&${stream}; sleep 0.1; printf '\\261a' >&${stream}; exit ${code}`];
        endpoint.setTenantProcessForTest({
            ...tenantProcess,
            spawnArgvPreparedAsync: (_file: string, args: readonly string[], options: Parameters<typeof tenantProcess.spawnArgvPreparedAsync>[2]) =>
                tenantProcess.spawnArgvPreparedAsync('/bin/sh', args.includes('fail') ? split('2', 1) : split('1', 0), options),
        });
        const failure = (e: Error): string => e.message;
        expect(await endpoint.gitForTest(repo, ['status'])).to.equal('espa\u00f1a');
        expect(await endpoint.gitForTest(repo, ['fail']).then(() => '', failure)).to.equal('espa\u00f1a');
        expect(await endpoint.runTenantCommandForTest(repo, 'rm', ['fail'], 5_000).then(() => '', failure)).to.contain('espa\u00f1a');
    });

    it('counts UTF-8 bytes from both pipes before decoding, including helper stdout', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        const block = Buffer.alloc(64 * 1024, 'ñ');
        let kills = 0;
        endpoint.setTenantProcessForTest({
            ...tenantProcess,
            spawnArgvPreparedAsync: async () => {
                const child = Object.assign(new EventEmitter(), {
                    stdout: new PassThrough(), stderr: new PassThrough(),
                    kill: () => { kills++; }
                });
                setImmediate(() => {
                    for (let i = 0; i < 256; i++) {
                        child.stdout.write(block);
                    }
                    child.stderr.write(Buffer.from('x'));
                    child.emit('close', 0);
                });
                return child;
            }
        });
        const failure = (error: Error): string => error.message;
        expect(await endpoint.gitForTest(repo, ['status']).then(() => '', failure)).to.include('exceeded 16777216 bytes');
        expect(await endpoint.runTenantCommandForTest(repo, 'cp', [], 5000).then(() => '', failure)).to.include('exceeded 16777216 bytes');
        expect(kills).to.equal(2);
    });

    for (const late of [false, true]) {
        it(`stops a tenant snapshot on its shared deadline when spawn returns ${late ? 'after' : 'before'} it`, async () => {
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            const endpoint = new TenantExecGitReviewEndpoint();
            endpoint.setDeadlineForTest(100);
            const calls: string[] = [];
            let killed = false;
            let release!: () => void;
            const pending = new Promise<void>(resolve => { release = resolve; });
            let cleaned!: () => void;
            const cleanup = new Promise<void>(resolve => { cleaned = resolve; });
            endpoint.setTenantProcessForTest({
                ...tenantProcess,
                spawnArgvPreparedAsync: async (file: string) => {
                    calls.push(file);
                    const child = Object.assign(new EventEmitter(), {
                        kill: () => {
                            killed = true;
                            setImmediate(() => child.emit('close', 1));
                        }
                    });
                    if (file === 'rm') {
                        setImmediate(() => {
                            child.emit('close', 0);
                            cleaned();
                        });
                    } else if (file === 'cp' && !late) {
                        setImmediate(() => child.emit('close', 0));
                    } else if (late) {
                        await pending;
                    }
                    return child;
                }
            });
            const failure = await endpoint.snapshotTaskTreeForTest(repo, true).then(() => '', (error: Error) => error.message);
            expect(failure).to.include('Snapshotting the worktree took longer');
            release();
            await cleanup;
            expect(killed).to.equal(true);
            expect(calls).to.deep.equal(late ? ['cp', 'rm'] : ['cp', 'git', 'rm']);
        });
    }

    it('never lets a stuck worktree snapshot hang the read that started it or a read that joined it', async () => {
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTaskSnapshotForTest(() => new Promise<string>(() => { /* wedged */ }), 50);
        const results = await Promise.all([
            endpoint.snapshotTaskTreeForTest(repo, true).then(() => 'resolved', (e: Error) => e.message),
            endpoint.snapshotTaskTreeForTest(repo, true).then(() => 'resolved', (e: Error) => e.message),
            endpoint.snapshotTaskTreeForTest(repo, false).then(() => 'resolved', (e: Error) => e.message),
        ]);
        for (const result of results) {
            expect(result).to.match(/Snapshotting the worktree took longer than/);
        }
        // The wedged snapshot is not reused: the next read takes a fresh one.
        endpoint.setTaskSnapshotForTest(async () => 'fresh-tree', 50);
        expect(await endpoint.snapshotTaskTreeForTest(repo, true)).to.equal('fresh-tree');
    });

    it('lets a stopped command end what it started before it is killed', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTenantProcessForTest(tenantProcess);
        // Stands in for the Docker wrapper, which ends the command inside the container when it is asked to stop.
        const done = path.join(repo, 'ended-inside');
        const polite = `trap 'echo yes > "${done}"; exit 143' TERM; while :; do sleep 0.05; done`;
        const failure = (error: Error): string => error.message;
        expect(await endpoint.runTenantCommandForTest(repo, 'sh', ['-c', polite], 300).then(() => '', failure)).to.contain('timed out');
        expect(fs.existsSync(done)).to.equal(true);
        const started = Date.now();
        expect(await endpoint.runTenantCommandForTest(repo, 'sh', ['-c', "trap '' TERM; while :; do sleep 0.05; done"], 300).then(() => '', failure)).to.contain('timed out');
        expect(Date.now() - started).to.be.within(2_000, 4_500);
    });

    it('leaves nothing of a stopped command running, even what ignores the request and holds no pipe', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const endpoint = new TenantExecGitReviewEndpoint();
        endpoint.setTenantProcessForTest(tenantProcess);
        const pidFile = path.join(repo, 'pid');
        const stubborn = `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 0.05; done' </dev/null >/dev/null 2>&1 & trap 'exit 143' TERM; while :; do sleep 0.05; done`;
        await endpoint.runTenantCommandForTest(repo, 'sh', ['-c', stubborn], 500).then(() => undefined, () => undefined);
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        const alive = (): boolean => {
            try {
                return process.kill(pid, 0);
            } catch {
                return false;
            }
        };
        for (let attempt = 0; attempt < 40 && alive(); attempt++) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        expect(alive()).to.equal(false);
    });
});
