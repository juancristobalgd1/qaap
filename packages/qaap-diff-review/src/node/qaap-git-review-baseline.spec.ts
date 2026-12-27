// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';
import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { snapshotWorktreeTree } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';

class BaselineGitReviewEndpoint extends QaapGitReviewEndpoint {
    changedSinceBaselineForTest(root: string, baseCommit: string): Promise<QaapGitChangedFile[]> {
        return this.collectChangedFilesSinceBaseline(root, baseCommit);
    }

    /** Skips the auth-bound repository resolution; the validation under test runs after it. */
    protected override resolveRepository(): Promise<string | undefined> {
        return Promise.resolve(this.repoRootForTest);
    }

    protected override resolveRepositoryBody(): Promise<string | undefined> {
        return Promise.resolve(this.repoRootForTest);
    }

    discardFileForTest(root: string, file: string, baseCommit: string): Promise<void> {
        return this.discardFile(root, file, baseCommit);
    }

    commitForTest(req: unknown, res: unknown): Promise<void> {
        return (this as unknown as { handleCommitWorkflow(req: unknown, res: unknown): Promise<void> }).handleCommitWorkflow(req, res);
    }

    repoRootForTest: string | undefined;

    snapshotCount = 0;

    /** Git commands run, by subcommand and arguments. */
    readonly gitCalls: string[][] = [];

    protected override git(root: string, args: string[]): Promise<string> {
        this.gitCalls.push(args);
        return super.git(root, args);
    }

    protected override gitWithIndexFile(...args: Parameters<QaapGitReviewEndpoint['gitWithIndexFile']>): ReturnType<QaapGitReviewEndpoint['gitWithIndexFile']> {
        this.gitCalls.push(args[1]);
        return super.gitWithIndexFile(...args);
    }

    changedForTest(root: string, baseCommit: string, reuseSnapshot: boolean): Promise<QaapGitChangedFile[]> {
        return this.collectChangedFilesSinceBaseline(root, baseCommit, reuseSnapshot);
    }

    protected override takeTaskSnapshot(root: string): Promise<string> {
        this.snapshotCount++;
        return super.takeTaskSnapshot(root);
    }

    gitInTenantForTest(root: string, args: readonly string[], timeoutMs: number): Promise<string> {
        return this.gitInTenant(root, args, undefined, undefined, timeoutMs);
    }

    setTenantProcessForTest(tenantProcess: unknown): void {
        (this as unknown as { tenantProcess: unknown }).tenantProcess = tenantProcess;
    }

    diffSinceBaselineForTest(root: string, file: string, baseCommit: string): Promise<string> {
        return (this as unknown as { computeFileDiffSinceBaseline(r: string, f: string, b: string, s: undefined): Promise<string> })
            .computeFileDiffSinceBaseline(root, file, baseCommit, undefined);
    }

    handleChangesForTest(req: unknown, res: unknown): Promise<void> {
        return (this as unknown as { handleChanges(req: unknown, res: unknown): Promise<void> }).handleChanges(req, res);
    }
}

/** True when `promise` rejects; the value is not needed by the caller. */
async function rejectsWith(promise: Promise<unknown>): Promise<boolean> {
    try {
        await promise;
        return false;
    } catch {
        return true;
    }
}

interface FakeRes {
    statusCode: number;
    body: unknown;
    status(code: number): FakeRes;
    json(payload: unknown): FakeRes;
}

const fakeRes = (): FakeRes => ({
    statusCode: 200,
    body: undefined,
    status(code: number): FakeRes { this.statusCode = code; return this; },
    json(payload: unknown): FakeRes { this.body = payload; return this; },
});

describe('qaap-git-review-endpoint task baseline', function (): void {
    this.timeout(20_000);

    let repo: string;
    const endpoint = new BaselineGitReviewEndpoint();
    const git = (args: string[]): string => execFileSync(
        'git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' },
    ).trim();

    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-review-baseline-'));
        git(['init', '-q']);
        git(['config', 'user.email', 'spec@qaap.test']);
        git(['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\n');
        git(['add', '-A']);
        git(['commit', '-qm', 'init']);
    });

    afterEach(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    it('lists only the files the task changed, not the dirt that was there before it', async () => {
        // Uncommitted edit made by the user before the task started.
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit before task\n');
        const indexDir = path.join(repo, '.git');
        const preTree = await snapshotWorktreeTree(
            repo,
            async (cwd, args, env) => ({ status: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }) }),
            indexDir,
        );
        expect(preTree).to.match(/^[0-9a-f]{40}$/);
        const baseCommit = execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'user.email=spec@qaap.test', '-c', 'user.name=qaap spec', 'commit-tree', preTree!, '-m', 'pre'], {
            cwd: repo,
            encoding: 'utf8',
        }).trim();

        // The task's own changes.
        fs.writeFileSync(path.join(repo, 'hello.txt'), 'hi\n');
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');

        const files = await endpoint.changedSinceBaselineForTest(repo, baseCommit);
        expect(files.map(file => [file.path, file.status]).sort()).to.deep.equal([['a.ts', 'M'], ['hello.txt', 'A']]);
        const hello = files.find(file => file.path === 'hello.txt');
        expect(hello?.adds).to.equal(1);
        expect(files.every(file => file.staged === false)).to.equal(true);
        expect(git(['status', '--porcelain'])).to.contain('README.md');
    });

    /** Pre-task dirt in README, a pre-task untracked file, then the baseline snapshot. */
    async function snapshotBaseline(): Promise<string> {
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit before task\n');
        fs.writeFileSync(path.join(repo, 'notes.txt'), 'untracked before task\n');
        const preTree = await snapshotWorktreeTree(
            repo,
            async (cwd, args, env) => ({ status: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }) }),
            path.join(repo, '.git'),
        );
        return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'user.email=spec@qaap.test', '-c', 'user.name=qaap spec', 'commit-tree', preTree!, '-m', 'pre'], {
            cwd: repo,
            encoding: 'utf8',
        }).trim();
    }

    it('discard with a baseline restores the pre-task content, not HEAD, and removes only task-created files', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'README.md'), 'task edit on top of user dirt\n');
        fs.writeFileSync(path.join(repo, 'hello.txt'), 'created by the task\n');
        await endpoint.discardFileForTest(repo, 'README.md', baseCommit);
        expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).to.equal('user edit before task\n');
        await endpoint.discardFileForTest(repo, 'hello.txt', baseCommit);
        expect(fs.existsSync(path.join(repo, 'hello.txt'))).to.equal(false);
        // Pre-task untracked file is untouched by discarding other files.
        expect(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8')).to.equal('untracked before task\n');
    });

    it('commit with a baseline stages and commits only the task changes, not pre-task dirt', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        fs.writeFileSync(path.join(repo, 'hello.txt'), 'created by the task\n');
        endpoint.repoRootForTest = repo;
        const res = { statusCode: 200, body: undefined as unknown, status(code: number) { this.statusCode = code; return this; }, json(payload: unknown) { this.body = payload; return this; } };
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        const committed = git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort();
        expect(committed).to.deep.equal(['a.ts', 'hello.txt']);
        // The pre-task edit is still uncommitted in the worktree.
        expect(git(['status', '--porcelain'])).to.contain('README.md');
    });

    it('discard fails without deleting anything when the baseline cannot be read', async () => {
        await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'hello.txt'), 'created by the task\n');
        const missing = '1'.repeat(40);
        expect(await rejectsWith(endpoint.discardFileForTest(repo, 'hello.txt', missing))).to.equal(true);
        expect(fs.readFileSync(path.join(repo, 'hello.txt'), 'utf8')).to.equal('created by the task\n');
    });

    it('discard takes the file state from the task diff, so a change the agent already committed is still discarded', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'hello.txt'), 'created by the task\n');
        git(['add', '--', 'hello.txt']);
        git(['commit', '-qm', 'agent commit']);
        await endpoint.discardFileForTest(repo, 'hello.txt', baseCommit);
        expect(fs.existsSync(path.join(repo, 'hello.txt'))).to.equal(false);
    });

    it('discard refuses a file the task did not change, instead of answering ok silently', async () => {
        const baseCommit = await snapshotBaseline();
        expect(await rejectsWith(endpoint.discardFileForTest(repo, 'notes.txt', baseCommit))).to.equal(true);
        expect(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8')).to.equal('untracked before task\n');
    });

    it('commit with a baseline succeeds when the task deleted a file that was never tracked', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        fs.rmSync(path.join(repo, 'notes.txt'));
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        expect(git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).to.deep.equal(['a.ts']);
    });

    it('commit with a baseline keeps what the user had already staged out of the task commit', async () => {
        fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged before the task\n');
        git(['add', '--', 'staged.txt']);
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        expect(git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).to.deep.equal(['a.ts']);
        expect(git(['diff', '--cached', '--name-only'])).to.equal('staged.txt');
    });

    it('commit with a baseline refuses (409) a file whose pre-task dirt the task also changed, and makes no commit', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'README.md'), 'task edit on top of user dirt\n');
        const head = git(['rev-parse', 'HEAD']);
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode).to.equal(409);
        expect(git(['rev-parse', 'HEAD'])).to.equal(head);
    });

    it('advances the baseline after a whole-tree retry so discard only undoes edits after that commit', async () => {
        const baseCommit = await snapshotBaseline();
        endpoint.repoRootForTest = repo;
        const file = path.join(repo, 'README.md');
        fs.writeFileSync(file, 'user edit before task\ntask edit\n');
        const conflict = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task', baseCommit } }, conflict);
        expect(conflict.statusCode).to.equal(409);
        const retry = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'all changes' } }, retry);
        expect(retry.statusCode, JSON.stringify(retry.body)).to.equal(200);
        const nextBase = (retry.body as { baseCommit: string }).baseCommit;
        expect(nextBase).to.equal(git(['rev-parse', 'HEAD']));
        fs.appendFileSync(file, 'later edit\n');
        await endpoint.discardFileForTest(repo, 'README.md', nextBase);
        expect(fs.readFileSync(file, 'utf8')).to.equal('user edit before task\ntask edit\n');
        expect(git(['status', '--porcelain'])).to.equal('');
    });

    it('a second commit of a file the task already committed succeeds with the baseline the first commit returned', async () => {
        const baseCommit = await snapshotBaseline();
        endpoint.repoRootForTest = repo;
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        const first = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'first task commit', baseCommit } }, first);
        expect(first.statusCode, JSON.stringify(first.body)).to.equal(200);
        const nextBase = (first.body as { baseCommit?: string }).baseCommit;
        expect(nextBase).to.match(/^[0-9a-f]{40}$/);
        // The refreshed baseline keeps the pre-task dirt and the pre-task untracked file, and holds the committed a.ts.
        expect(git(['show', `${nextBase}:a.ts`])).to.equal('one\ntwo');
        expect(git(['show', `${nextBase}:README.md`])).to.equal('user edit before task');
        expect(git(['show', `${nextBase}:notes.txt`])).to.equal('untracked before task');
        expect(git(['rev-parse', '--verify', '-q', `refs/qaap/task-baselines/${nextBase}`])).to.equal(nextBase);

        // The task edits the same file again.
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\n');

        // (The original baseline no longer reads this file as pre-task dirt either: the version it holds is one HEAD's history
        // held. The advanced baseline is still what keeps the next commit to just the new task change.)

        // The refreshed baseline commits only the new task change.
        const second = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'second task commit', baseCommit: nextBase } }, second);
        expect(second.statusCode, JSON.stringify(second.body)).to.equal(200);
        expect(git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).to.deep.equal(['a.ts']);
        expect(git(['show', 'HEAD:a.ts'])).to.equal('one\ntwo\nthree');
        expect(git(['status', '--porcelain'])).to.contain('README.md');
        expect((second.body as { baseCommit?: string }).baseCommit).to.match(/^[0-9a-f]{40}$/).and.not.equal(nextBase);
        // The task's changes since the refreshed baseline are now empty.
        const remaining = await endpoint.changedSinceBaselineForTest(repo, (second.body as { baseCommit: string }).baseCommit);
        expect(remaining).to.deep.equal([]);
    });

    it('commit with a baseline takes a file the agent committed itself and then edited again: HEAD moved, that is not pre-task dirt', async () => {
        const baseCommit = await snapshotBaseline();
        endpoint.repoRootForTest = repo;
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        git(['add', '--', 'a.ts']);
        git(['commit', '-qm', 'agent commit']);
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\n');
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        expect(git(['show', 'HEAD:a.ts'])).to.equal('one\ntwo\nthree');
        expect(git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).to.deep.equal(['a.ts']);
        // The pre-task dirt is still only in the worktree.
        expect(git(['status', '--porcelain'])).to.contain('README.md');
    });

    it('commit with a baseline takes a file the agent created, committed and edited again', async () => {
        const baseCommit = await snapshotBaseline();
        endpoint.repoRootForTest = repo;
        fs.writeFileSync(path.join(repo, 'made.ts'), 'v1\n');
        git(['add', '--', 'made.ts']);
        git(['commit', '-qm', 'agent creates made.ts']);
        fs.writeFileSync(path.join(repo, 'made.ts'), 'v1\nv2\n');
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        expect(git(['show', 'HEAD:made.ts'])).to.equal('v1\nv2');
    });

    it('commit with a baseline still refuses (409) real pre-task dirt after HEAD moved on, and makes no commit', async () => {
        const baseCommit = await snapshotBaseline();
        endpoint.repoRootForTest = repo;
        // The agent commits an unrelated file, so HEAD moves, then edits the file that had user dirt before the task.
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        git(['add', '--', 'a.ts']);
        git(['commit', '-qm', 'agent commit']);
        fs.writeFileSync(path.join(repo, 'README.md'), 'task edit on top of user dirt\n');
        const head = git(['rev-parse', 'HEAD']);
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode).to.equal(409);
        expect(git(['rev-parse', 'HEAD'])).to.equal(head);
    });

    it('a user commit, then an agent commit of the same file, then a further edit, still commits with the advanced baseline', async () => {
        const baseCommit = await snapshotBaseline();
        endpoint.repoRootForTest = repo;
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        const first = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'first task commit', baseCommit } }, first);
        expect(first.statusCode, JSON.stringify(first.body)).to.equal(200);
        const nextBase = (first.body as { baseCommit: string }).baseCommit;
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\n');
        git(['add', '--', 'a.ts']);
        git(['commit', '-qm', 'agent commit']);
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\nfour\n');
        const second = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'second task commit', baseCommit: nextBase } }, second);
        expect(second.statusCode, JSON.stringify(second.body)).to.equal(200);
        expect(git(['show', 'HEAD:a.ts'])).to.equal('one\ntwo\nthree\nfour');
    });

    it('the per-file diff compares the baseline with the worktree: a file untracked before the task shows its task edit, not a deletion', async () => {
        const baseCommit = await snapshotBaseline();
        // notes.txt was untracked before the task; `git diff <commit> -- file` would read it as deleted.
        fs.writeFileSync(path.join(repo, 'notes.txt'), 'changed by the task\n');
        const patch = await endpoint.diffSinceBaselineForTest(repo, 'notes.txt', baseCommit);
        expect(patch).to.contain('+changed by the task');
        expect(patch).to.not.contain('deleted file');
        // The baseline line is the removed side: the patch is against the baseline, not against HEAD.
        expect(patch).to.contain('-untracked before task');
    });

    it('the per-file diff shows a task-created file as added', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'hello.txt'), 'hi\n');
        const patch = await endpoint.diffSinceBaselineForTest(repo, 'hello.txt', baseCommit);
        expect(patch).to.contain('+hi');
        expect(patch).to.not.contain('deleted file');
    });

    it('concurrent reads join a running snapshot or repeat it once, and a write always takes its own', async () => {
        const baseCommit = await snapshotBaseline();
        const probe = new BaselineGitReviewEndpoint();
        const before = probe.snapshotCount;
        await Promise.all([
            probe.changedForTest(repo, baseCommit, true),
            probe.changedForTest(repo, baseCommit, true),
            probe.changedForTest(repo, baseCommit, true),
        ]);
        // The first read starts a snapshot; the reads that arrived while it ran repeat it once and share that repeat.
        expect(probe.snapshotCount - before).to.be.at.most(2);
        const afterReads = probe.snapshotCount;
        await probe.changedForTest(repo, baseCommit, false);
        expect(probe.snapshotCount - afterReads).to.equal(1);
    });

    it('a read that arrives while a snapshot runs never returns a tree from before it arrived', async () => {
        const baseCommit = await snapshotBaseline();
        const probe = new BaselineGitReviewEndpoint();
        const first = probe.changedForTest(repo, baseCommit, true);
        // Edit after the first snapshot started, then read: the read must see the edit.
        fs.writeFileSync(path.join(repo, 'late.txt'), 'written while a snapshot ran\n');
        const second = await probe.changedForTest(repo, baseCommit, true);
        await first;
        expect(second.map(file => file.path)).to.include('late.txt');
    });

    it('discard and per-file diff use literal pathspecs: app/[id]/page.tsx never reaches app/i/page.tsx', async () => {
        fs.mkdirSync(path.join(repo, 'app', '[id]'), { recursive: true });
        fs.mkdirSync(path.join(repo, 'app', 'i'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic committed\n');
        fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static committed\n');
        git(['add', '-A']);
        git(['commit', '-qm', 'routes']);
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic task edit\n');
        fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static task edit\n');
        await endpoint.discardFileForTest(repo, 'app/[id]/page.tsx', baseCommit);
        expect(fs.readFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'utf8')).to.equal('dynamic committed\n');
        expect(fs.readFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'utf8')).to.equal('static task edit\n');
    });

    it('the per-file diff and the task commit use literal pathspecs: a neighbour matched by the brackets is left alone', async () => {
        fs.mkdirSync(path.join(repo, 'app', '[id]'), { recursive: true });
        fs.mkdirSync(path.join(repo, 'app', 'i'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic committed\n');
        fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static committed\n');
        git(['add', '-A']);
        git(['commit', '-qm', 'routes']);
        // The user staged a change to the neighbour before the task started.
        fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static staged before task\n');
        git(['add', '--', 'app/i/page.tsx']);
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic task edit\n');
        const patch = await endpoint.diffSinceBaselineForTest(repo, 'app/[id]/page.tsx', baseCommit);
        expect(patch).to.contain('dynamic task edit');
        expect(patch).to.not.contain('static');
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'dynamic route', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        expect(git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).to.deep.equal(['app/[id]/page.tsx']);
        // A reset that matched the neighbour would have unstaged it.
        expect(git(['diff', '--cached', '--name-only'])).to.equal('app/i/page.tsx');
    });

    it('discard refuses a nested repository (gitlink) instead of deleting it', async () => {
        const baseCommit = await snapshotBaseline();
        const nested = path.join(repo, 'vendor', 'sub');
        fs.mkdirSync(nested, { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: nested });
        execFileSync('git', ['-c', 'user.email=spec@qaap.test', '-c', 'user.name=qaap spec', 'commit', '-q', '--allow-empty', '-m', 'nested'], { cwd: nested });
        expect(await rejectsWith(endpoint.discardFileForTest(repo, 'vendor/sub', baseCommit))).to.equal(true);
        expect(fs.existsSync(path.join(nested, '.git'))).to.equal(true);
    });

    it('commit with a baseline answers 200 with a warning when the real index cannot be reset, and keeps the commit', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        endpoint.repoRootForTest = repo;
        // A stale index lock makes the post-commit reset of the real index fail; the commit itself does not need it.
        fs.writeFileSync(path.join(repo, '.git', 'index.lock'), '');
        const res = fakeRes();
        try {
            await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        } finally {
            fs.rmSync(path.join(repo, '.git', 'index.lock'), { force: true });
        }
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        expect((res.body as { warning?: string }).warning).to.be.a('string');
        expect(git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).to.deep.equal(['a.ts']);
    });

    it('a refused task commit (409) creates no branch', async () => {
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, 'README.md'), 'task edit on top of user dirt\n');
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'create-branch-commit', message: 'task work', branchName: 'task-branch', baseCommit } }, res);
        expect(res.statusCode).to.equal(409);
        expect(git(['branch', '--list', 'task-branch'])).to.equal('');
    });

    /** Commits the task through the endpoint and answers the response body; the commit must succeed. */
    async function commitTask(baseCommit: string): Promise<{ readonly baseCommit: string }> {
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
        return res.body as { readonly baseCommit: string };
    }

    const committedPaths = (): string[] => git(['show', '--no-renames', '--name-status', '-z', '--format=', 'HEAD']).split('\0').filter(Boolean);

    it('a task commit runs a fixed number of git commands, however many files changed', async () => {
        const commitFiles = async (count: number): Promise<number> => {
            const baseCommit = await snapshotBaseline();
            for (let index = 0; index < count; index++) {
                fs.writeFileSync(path.join(repo, `made-${count}-${index}.txt`), `${index}\n`);
            }
            endpoint.gitCalls.length = 0;
            await commitTask(baseCommit);
            expect(committedPaths()).to.have.length(count * 2);
            return endpoint.gitCalls.length;
        };
        const one = await commitFiles(1);
        expect(await commitFiles(60)).to.equal(one);
    });

    it('a task commit splits a very long path list and still commits every file, additions and deletions', async () => {
        const directory = `${'d'.repeat(60)}/${'e'.repeat(60)}`;
        fs.mkdirSync(path.join(repo, directory), { recursive: true });
        for (let index = 0; index < 150; index++) {
            fs.writeFileSync(path.join(repo, directory, `old-${index}`), `old ${index}\n`);
        }
        git(['add', '--', 'd'.repeat(60)]);
        git(['commit', '-qm', 'many files']);
        const baseCommit = await snapshotBaseline();
        for (let index = 0; index < 150; index++) {
            fs.rmSync(path.join(repo, directory, `old-${index}`));
            fs.writeFileSync(path.join(repo, directory, `new-${index}`), `completely different content ${index * 7}\n`);
        }
        endpoint.gitCalls.length = 0;
        const { baseCommit: next } = await commitTask(baseCommit);
        const lengths = endpoint.gitCalls.map(args => args.join(' ').length);
        expect(Math.max(...lengths)).to.be.below(24_000);
        expect(endpoint.gitCalls.filter(args => args.includes('--force-remove')).length).to.be.greaterThan(2);
        const inHead = git(['ls-tree', '-r', '--name-only', 'HEAD', '--', `${directory}/`]).split('\n');
        expect(inHead).to.have.length(150);
        expect(inHead.every(file => file.startsWith(`${directory}/new-`))).to.equal(true);
        expect(git(['diff', '--name-only', next, 'HEAD']).split('\n').sort()).to.deep.equal(['README.md', 'notes.txt']);
        expect(git(['status', '--porcelain', '--', directory])).to.equal('');
    });

    it('a task commit takes a file that became a directory, and a directory that became a file', async () => {
        fs.mkdirSync(path.join(repo, 'dir'));
        fs.writeFileSync(path.join(repo, 'dir', 'inner.ts'), 'inner\n');
        git(['add', '--', 'dir']);
        git(['commit', '-qm', 'dir']);
        const baseCommit = await snapshotBaseline();
        fs.rmSync(path.join(repo, 'a.ts'));
        fs.mkdirSync(path.join(repo, 'a.ts'));
        fs.writeFileSync(path.join(repo, 'a.ts', 'part.ts'), 'part of a\n');
        fs.rmSync(path.join(repo, 'dir'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'dir'), 'now a file\n');
        const { baseCommit: next } = await commitTask(baseCommit);
        expect(git(['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')).to.deep.equal(['README.md', 'a.ts/part.ts', 'dir']);
        expect(git(['ls-tree', '-r', '--name-only', next]).split('\n')).to.deep.equal(['README.md', 'a.ts/part.ts', 'dir', 'notes.txt']);
    });

    it('a task commit refuses to replace a directory that holds files HEAD gained after the baseline', async () => {
        const baseCommit = await snapshotBaseline();
        fs.mkdirSync(path.join(repo, 'lib'));
        fs.writeFileSync(path.join(repo, 'lib', 'kept.ts'), 'committed after the baseline\n');
        git(['add', '--', 'lib']);
        git(['commit', '-qm', 'later commit']);
        const head = git(['rev-parse', 'HEAD']);
        fs.rmSync(path.join(repo, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'lib'), 'a file now\n');
        endpoint.repoRootForTest = repo;
        const res = fakeRes();
        await endpoint.commitForTest({ body: { action: 'commit', message: 'task work', baseCommit } }, res);
        expect(res.statusCode).to.not.equal(200);
        expect(git(['rev-parse', 'HEAD'])).to.equal(head);
    });

    it('names git reads as options or pathspec magic are committed and discarded like any other file', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip(); // ':' is not allowed in a Windows file name.
        }
        for (const name of [':a.ts', '-x']) {
            fs.writeFileSync(path.join(repo, name), 'before\n');
        }
        git(['--literal-pathspecs', 'add', '--', ':a.ts', '-x']);
        git(['commit', '-qm', 'odd names']);
        const baseCommit = await snapshotBaseline();
        fs.writeFileSync(path.join(repo, ':a.ts'), 'task edit\n');
        await endpoint.discardFileForTest(repo, ':a.ts', baseCommit);
        expect(fs.readFileSync(path.join(repo, ':a.ts'), 'utf8')).to.equal('before\n');

        fs.writeFileSync(path.join(repo, ':a.ts'), 'task edit\n');
        fs.rmSync(path.join(repo, '-x'));
        await commitTask(baseCommit);
        expect(committedPaths()).to.deep.equal(['D', '-x', 'M', ':a.ts']);
    });

    it('a git call that times out kills its process group and rejects even if a descendant keeps the pipes open', async function (): Promise<void> {
        this.timeout(15_000);
        // The shell's child (a detached sleep) leaves the process group and holds stdout open, as a stray descendant would.
        const script = "node -e \"require('child_process').spawn('sleep', ['8'], { detached: true, stdio: ['ignore', 1, 2] }).unref()\"";
        endpoint.setTenantProcessForTest({
            spawnArgvPreparedAsync: async (_file: string, _args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: string[]; detached?: boolean }) =>
                spawn('sh', ['-c', script], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: options.detached }),
            resolveProcessEnv: (_cwd: string, base: NodeJS.ProcessEnv) => base,
        });
        const started = Date.now();
        expect(await rejectsWith(endpoint.gitInTenantForTest(repo, ['status'], 200))).to.equal(true);
        expect(Date.now() - started).to.be.below(9_000);
    });

    it('answers 400 for a baseCommit that is not a full commit id or does not exist', async () => {
        endpoint.repoRootForTest = repo;
        for (const baseCommit of ['zz', 'HEAD', '0'.repeat(40)]) {
            const res = fakeRes();
            await endpoint.handleChangesForTest({ query: { root: repo, baseCommit } }, res);
            expect(res.statusCode, baseCommit).to.equal(400);
        }
    });
});
