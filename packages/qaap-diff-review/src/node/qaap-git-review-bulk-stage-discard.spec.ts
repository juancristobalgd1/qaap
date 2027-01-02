// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { snapshotWorktreeTree } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';

interface FakeRes {
    statusCode: number;
    body: unknown;
    status(code: number): FakeRes;
    json(payload: unknown): FakeRes;
}

const fakeRes = (): FakeRes => ({
    statusCode: 200,
    body: undefined,
    status(code: number): FakeRes {
        this.statusCode = code;
        return this;
    },
    json(payload: unknown): FakeRes {
        this.body = payload;
        return this;
    },
});

function createDirectoryLinkIfSupported(target: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(target, linkPath, 'dir');
        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) {
            throw error;
        }
        return false;
    }
}

class BulkGitReviewEndpoint extends QaapGitReviewEndpoint {
    repoRootForTest: string | undefined;
    snapshotCount = 0;
    invalidateCount = 0;
    readonly gitCalls: string[][] = [];

    protected override resolveRepositoryBody(): Promise<string | undefined> {
        return Promise.resolve(this.repoRootForTest);
    }

    protected override git(root: string, args: string[], signal?: AbortSignal): Promise<string> {
        this.gitCalls.push(args);
        return super.git(root, args, signal);
    }

    protected override takeTaskSnapshot(root: string, signal?: AbortSignal): Promise<string> {
        this.snapshotCount++;
        return super.takeTaskSnapshot(root, signal);
    }

    protected override invalidateTaskSnapshot(root: string): void {
        this.invalidateCount++;
        super.invalidateTaskSnapshot(root);
    }

    handleStageForTest(req: unknown, res: unknown): Promise<void> {
        return (this as unknown as { handleStage(req: unknown, res: unknown): Promise<void> }).handleStage(req, res);
    }

    handleDiscardForTest(req: unknown, res: unknown): Promise<void> {
        return (this as unknown as { handleDiscard(req: unknown, res: unknown): Promise<void> }).handleDiscard(req, res);
    }
}

describe('qaap-git-review-endpoint bulk stage and discard', function (): void {
    this.timeout(30_000);

    let repo: string;
    let outsideDir: string;
    let endpoint: BulkGitReviewEndpoint;

    const git = (args: string[], cwd: string = repo): string =>
        execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });

    async function snapshotBaseline(): Promise<string> {
        const preTree = await snapshotWorktreeTree(
            repo,
            async (cwd, args, env) => ({ status: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }) }),
            path.join(repo, '.git'),
        );
        expect(preTree).to.match(/^[0-9a-f]{40}$/);
        return execFileSync(
            'git',
            [
                '-c', 'core.autocrlf=false',
                '-c', 'core.hooksPath=/dev/null',
                '-c', 'user.email=spec@qaap.test',
                '-c', 'user.name=qaap spec',
                'commit-tree', preTree!, '-m', 'baseline',
            ],
            { cwd: repo, encoding: 'utf8' },
        ).trim();
    }

    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-bulk-spec-'));
        outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-bulk-outside-'));
        fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'do not touch\n');
        git(['init', '-q']);
        git(['config', 'user.email', 'spec@qaap.test']);
        git(['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(repo, 'README.md'), 'base readme\n');
        fs.writeFileSync(path.join(repo, 'mod.ts'), 'export const v = 1;\n');
        fs.writeFileSync(path.join(repo, 'del-unstaged.ts'), 'gone unstaged\n');
        fs.writeFileSync(path.join(repo, 'del-staged.ts'), 'gone staged\n');
        fs.writeFileSync(path.join(repo, 'rename-old.ts'), 'export const renamed = true;\n');
        fs.mkdirSync(path.join(repo, 'app', '[id]'), { recursive: true });
        fs.mkdirSync(path.join(repo, 'app', 'i'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic base\n');
        fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static base\n');
        fs.writeFileSync(path.join(repo, 'file with spaces.ts'), 'spaces base\n');
        fs.writeFileSync(path.join(repo, 'café résumé.ts'), 'unicode base\n');
        git(['add', '-A']);
        git(['commit', '-qm', 'init']);

        endpoint = new BulkGitReviewEndpoint();
        endpoint.repoRootForTest = repo;
    });

    afterEach(() => {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    describe('bulk /stage', () => {
        it('stages modified, untracked, deleted, renamed, and special-char files in one batch', async () => {
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'export const v = 2;\n');
            fs.writeFileSync(path.join(repo, 'untracked new.ts'), 'hello\n');
            fs.writeFileSync(path.join(repo, 'café résumé.ts'), 'unicode changed\n');
            fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic changed\n');
            fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static untouched-by-stage\n');
            fs.rmSync(path.join(repo, 'del-unstaged.ts'));
            git(['rm', '-q', 'del-staged.ts']);
            git(['mv', 'rename-old.ts', 'rename-new.ts']);
            fs.writeFileSync(path.join(repo, 'rename-new.ts'), 'export const renamed = false;\n');

            endpoint.gitCalls.length = 0;
            endpoint.invalidateCount = 0;
            const res = fakeRes();
            await endpoint.handleStageForTest({
                body: {
                    root: repo,
                    files: [
                        'mod.ts',
                        'untracked new.ts',
                        'café résumé.ts',
                        'app/[id]/page.tsx',
                        'del-unstaged.ts',
                        'del-staged.ts',
                        'rename-new.ts',
                    ],
                },
            }, res);

            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            expect(res.body).to.deep.equal({ ok: true });
            expect(endpoint.invalidateCount).to.equal(1);

            const staged = git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean).sort();
            expect(staged).to.include.members([
                'mod.ts',
                'untracked new.ts',
                'café résumé.ts',
                'app/[id]/page.tsx',
                'del-unstaged.ts',
                'del-staged.ts',
                'rename-new.ts',
            ]);
            // Literal pathspecs: app/[id]/page.tsx must not stage app/i/page.tsx.
            expect(staged).to.not.include('app/i/page.tsx');
        });

        it('keeps backward-compatible single file payload working identically', async () => {
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'export const v = 2;\n');
            const res = fakeRes();
            await endpoint.handleStageForTest({ body: { root: repo, file: 'mod.ts' } }, res);
            expect(res.statusCode).to.equal(200);
            expect(git(['diff', '--cached', '--name-only']).trim()).to.equal('mod.ts');
        });

        it('treats empty files array as a clean no-op without running git', async () => {
            endpoint.gitCalls.length = 0;
            const res = fakeRes();
            await endpoint.handleStageForTest({ body: { root: repo, files: [] } }, res);
            expect(res.statusCode).to.equal(200);
            expect(res.body).to.deep.equal({ ok: true });
            expect(endpoint.gitCalls).to.deep.equal([]);
        });

        it('rejects invalid, traversal, .git, and symlink-ancestor paths before mutating anything', async () => {
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'export const v = 2;\n');
            const linkCreated = createDirectoryLinkIfSupported(outsideDir, path.join(repo, 'escape-link'));

            const badPayloads: Array<Record<string, unknown>> = [
                { root: repo },
                { root: repo, files: 'mod.ts' },
                { root: repo, file: 'mod.ts', files: ['mod.ts'] },
                { root: repo, files: ['mod.ts', '../outside.ts'] },
                { root: repo, files: ['mod.ts', '/tmp/abs.ts'] },
                { root: repo, files: ['mod.ts', '.git/config'] },
                { root: repo, files: ['mod.ts', '.git'] },
                { root: repo, files: ['mod.ts', 'sub/.GIT/HEAD'] },
                { root: repo, files: ['mod.ts', '.'] },
                { root: repo, files: ['mod.ts', 'bad\0path'] },
                { root: repo, files: ['mod.ts', ''] },
                ...(linkCreated ? [{ root: repo, files: ['mod.ts', 'escape-link/secret.txt'] }] : []),
            ];

            for (const payload of badPayloads) {
                endpoint.gitCalls.length = 0;
                const res = fakeRes();
                await endpoint.handleStageForTest({ body: payload }, res);
                expect(res.statusCode, JSON.stringify(payload)).to.equal(400);
                expect(endpoint.gitCalls, JSON.stringify(payload)).to.deep.equal([]);
                // mod.ts must still be unstaged.
                expect(git(['diff', '--cached', '--name-only']).trim()).to.equal('');
            }
        });

        it('chunks 200+ long paths under the git argument budget and stages every file', async () => {
            const dir = `${'s'.repeat(60)}/${'t'.repeat(60)}`;
            fs.mkdirSync(path.join(repo, dir), { recursive: true });
            const paths: string[] = [];
            for (let i = 0; i < 210; i++) {
                const rel = `${dir}/file-${i}.ts`;
                fs.writeFileSync(path.join(repo, rel), `export const n = ${i};\n`);
                paths.push(rel);
            }

            endpoint.gitCalls.length = 0;
            const res = fakeRes();
            await endpoint.handleStageForTest({ body: { root: repo, files: paths } }, res);
            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            const addCalls = endpoint.gitCalls.filter(args => args.includes('add'));
            expect(addCalls.length).to.be.greaterThan(1);
            expect(Math.max(...addCalls.map(args => args.join(' ').length))).to.be.below(20_000);
            const staged = git(['diff', '--cached', '--name-only']).trim().split('\n');
            expect(staged).to.have.length(210);
        });
    });

    describe('bulk /discard without baseCommit', () => {
        it('discards modified, untracked, staged-new (A/AM/AD), deleted, renamed, and special-char files with ONE git status call', async () => {
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'export const v = 99;\n');
            fs.writeFileSync(path.join(repo, 'file with spaces.ts'), 'spaces edited\n');
            fs.writeFileSync(path.join(repo, 'café résumé.ts'), 'unicode edited\n');
            fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic edited\n');
            fs.writeFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'static keep\n');
            fs.writeFileSync(path.join(repo, 'untracked file.txt'), 'temp\n');
            fs.writeFileSync(path.join(repo, 'staged-a.ts'), 'new a\n');
            git(['add', 'staged-a.ts']);
            fs.writeFileSync(path.join(repo, 'staged-am.ts'), 'new am v1\n');
            git(['add', 'staged-am.ts']);
            fs.writeFileSync(path.join(repo, 'staged-am.ts'), 'new am v2\n');
            fs.writeFileSync(path.join(repo, 'staged-ad.ts'), 'new ad\n');
            git(['add', 'staged-ad.ts']);
            fs.rmSync(path.join(repo, 'staged-ad.ts'));
            fs.rmSync(path.join(repo, 'del-unstaged.ts'));
            git(['rm', '-q', 'del-staged.ts']);
            git(['mv', 'rename-old.ts', 'rename-new.ts']);
            fs.writeFileSync(path.join(repo, 'rename-new.ts'), 'export const renamed = false;\n');
            const linkCreated = createDirectoryLinkIfSupported(outsideDir, path.join(repo, 'untracked-dir-link'));

            const targetFiles = [
                'mod.ts',
                'file with spaces.ts',
                'café résumé.ts',
                'app/[id]/page.tsx',
                'untracked file.txt',
                'staged-a.ts',
                'staged-am.ts',
                'staged-ad.ts',
                'del-unstaged.ts',
                'del-staged.ts',
                'rename-new.ts',
                'README.md', // clean file should be ignored safely
                ...(linkCreated ? ['untracked-dir-link'] : []),
            ];

            endpoint.gitCalls.length = 0;
            endpoint.invalidateCount = 0;
            const res = fakeRes();
            await endpoint.handleDiscardForTest({ body: { root: repo, files: targetFiles } }, res);

            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            expect(endpoint.invalidateCount).to.equal(1);
            const statusCalls = endpoint.gitCalls.filter(args => args[0] === 'status');
            expect(statusCalls).to.have.length(1);

            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('export const v = 1;\n');
            expect(fs.readFileSync(path.join(repo, 'file with spaces.ts'), 'utf8')).to.equal('spaces base\n');
            expect(fs.readFileSync(path.join(repo, 'café résumé.ts'), 'utf8')).to.equal('unicode base\n');
            expect(fs.readFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'utf8')).to.equal('dynamic base\n');
            // Literal pathspec: app/i/page.tsx was NOT in targetFiles and must remain edited.
            expect(fs.readFileSync(path.join(repo, 'app', 'i', 'page.tsx'), 'utf8')).to.equal('static keep\n');
            expect(fs.existsSync(path.join(repo, 'untracked file.txt'))).to.equal(false);
            expect(fs.existsSync(path.join(repo, 'staged-a.ts'))).to.equal(false);
            expect(fs.existsSync(path.join(repo, 'staged-am.ts'))).to.equal(false);
            expect(fs.existsSync(path.join(repo, 'staged-ad.ts'))).to.equal(false);
            expect(fs.readFileSync(path.join(repo, 'del-unstaged.ts'), 'utf8')).to.equal('gone unstaged\n');
            expect(fs.readFileSync(path.join(repo, 'del-staged.ts'), 'utf8')).to.equal('gone staged\n');
            expect(fs.existsSync(path.join(repo, 'rename-new.ts'))).to.equal(false);
            expect(fs.readFileSync(path.join(repo, 'rename-old.ts'), 'utf8')).to.equal('export const renamed = true;\n');
            if (linkCreated) {
                expect(fs.existsSync(path.join(repo, 'untracked-dir-link'))).to.equal(false);
                // The symlink target directory outside the repo must never be deleted.
                expect(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8')).to.equal('do not touch\n');
            }
            expect(git(['status', '--porcelain=v1']).trim()).to.equal('M app/i/page.tsx');
        });

        it('handles unborn repositories (no HEAD commit) with staged and untracked files', async () => {
            const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-unborn-'));
            try {
                git(['init', '-q'], unborn);
                fs.writeFileSync(path.join(unborn, 'a.ts'), 'staged v1\n');
                git(['add', 'a.ts'], unborn);
                fs.writeFileSync(path.join(unborn, 'a.ts'), 'staged v2\n');
                fs.writeFileSync(path.join(unborn, 'b.ts'), 'untracked\n');
                endpoint.repoRootForTest = unborn;
                const res = fakeRes();
                await endpoint.handleDiscardForTest({ body: { root: unborn, files: ['a.ts', 'b.ts'] } }, res);
                expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
                expect(fs.existsSync(path.join(unborn, 'a.ts'))).to.equal(false);
                expect(fs.existsSync(path.join(unborn, 'b.ts'))).to.equal(false);
                expect(git(['status', '--porcelain=v1'], unborn).trim()).to.equal('');
            } finally {
                fs.rmSync(unborn, { recursive: true, force: true });
            }
        });

        it('keeps backward-compatible single file payload working identically', async () => {
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'changed\n');
            const res = fakeRes();
            await endpoint.handleDiscardForTest({ body: { root: repo, file: 'mod.ts' } }, res);
            expect(res.statusCode).to.equal(200);
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('export const v = 1;\n');
        });

        it('rejects traversal and .git paths before mutating any file in the batch', async () => {
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'keep this edit\n');
            const res = fakeRes();
            await endpoint.handleDiscardForTest({ body: { root: repo, files: ['mod.ts', '../outside.ts'] } }, res);
            expect(res.statusCode).to.equal(400);
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('keep this edit\n');

            const gitRes = fakeRes();
            await endpoint.handleDiscardForTest({ body: { root: repo, files: ['mod.ts', '.git/HEAD'] } }, gitRes);
            expect(gitRes.statusCode).to.equal(400);
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('keep this edit\n');
        });

        it('chunks 200+ mixed long paths under budget and discards every file cleanly', async () => {
            const dir = `${'a'.repeat(55)}/${'b'.repeat(55)}`;
            fs.mkdirSync(path.join(repo, dir), { recursive: true });
            for (let i = 0; i < 120; i++) {
                fs.writeFileSync(path.join(repo, dir, `tracked-${i}.ts`), `base ${i}\n`);
            }
            git(['add', '-A']);
            git(['commit', '-qm', 'seed 120 tracked']);

            const targets: string[] = [];
            for (let i = 0; i < 60; i++) {
                const rel = `${dir}/tracked-${i}.ts`;
                fs.writeFileSync(path.join(repo, rel), `modified ${i}\n`);
                targets.push(rel);
            }
            for (let i = 60; i < 120; i++) {
                const rel = `${dir}/tracked-${i}.ts`;
                fs.rmSync(path.join(repo, rel));
                targets.push(rel);
            }
            for (let i = 0; i < 50; i++) {
                const rel = `${dir}/untracked-${i}.ts`;
                fs.writeFileSync(path.join(repo, rel), `untracked ${i}\n`);
                targets.push(rel);
            }
            for (let i = 0; i < 50; i++) {
                const rel = `${dir}/staged-new-${i}.ts`;
                fs.writeFileSync(path.join(repo, rel), `staged ${i}\n`);
                targets.push(rel);
            }
            git(['add', '--', ...targets.filter(p => p.includes('staged-new-'))]);

            endpoint.gitCalls.length = 0;
            const res = fakeRes();
            await endpoint.handleDiscardForTest({ body: { root: repo, files: targets } }, res);

            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            expect(endpoint.gitCalls.filter(args => args[0] === 'status')).to.have.length(1);
            expect(Math.max(...endpoint.gitCalls.map(args => args.join(' ').length))).to.be.below(20_000);
            expect(git(['status', '--porcelain=v1']).trim()).to.equal('');
        });
    });

    describe('bulk /discard with baseCommit', () => {
        it('takes ONE worktree snapshot, restores baseline content, preserves pre-task dirt/index, and removes task-created files', async () => {
            // Pre-task dirt: modified file, untracked file, and pre-staged file.
            fs.writeFileSync(path.join(repo, 'README.md'), 'pre-task user edit\n');
            fs.writeFileSync(path.join(repo, 'pre-untracked.txt'), 'pre-task untracked\n');
            fs.writeFileSync(path.join(repo, 'pre-staged.txt'), 'pre-task staged\n');
            git(['add', 'pre-staged.txt']);
            const baseCommit = await snapshotBaseline();

            // Task changes: edit pre-task dirty file, edit clean tracked file, delete file, add untracked,
            // add staged-new (AM), rename file, edit special-char files.
            fs.writeFileSync(path.join(repo, 'README.md'), 'task overwrote user edit\n');
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'task edit\n');
            fs.rmSync(path.join(repo, 'del-unstaged.ts'));
            fs.writeFileSync(path.join(repo, 'task-new.txt'), 'created by task\n');
            fs.writeFileSync(path.join(repo, 'task-staged.txt'), 'created and staged v1\n');
            git(['add', 'task-staged.txt']);
            fs.writeFileSync(path.join(repo, 'task-staged.txt'), 'created and staged v2\n');
            git(['mv', 'rename-old.ts', 'rename-new.ts']);
            fs.writeFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'dynamic task edit\n');
            fs.writeFileSync(path.join(repo, 'café résumé.ts'), 'unicode task edit\n');

            endpoint.gitCalls.length = 0;
            endpoint.snapshotCount = 0;
            endpoint.invalidateCount = 0;
            const res = fakeRes();
            await endpoint.handleDiscardForTest({
                body: {
                    root: repo,
                    baseCommit,
                    files: [
                        'README.md',
                        'mod.ts',
                        'del-unstaged.ts',
                        'task-new.txt',
                        'task-staged.txt',
                        'rename-new.ts',
                        'app/[id]/page.tsx',
                        'café résumé.ts',
                    ],
                },
            }, res);

            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            expect(endpoint.snapshotCount).to.equal(1);
            expect(endpoint.invalidateCount).to.equal(1);

            // Baseline content restored, pre-task dirt preserved, task-created files removed.
            expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).to.equal('pre-task user edit\n');
            expect(fs.readFileSync(path.join(repo, 'pre-untracked.txt'), 'utf8')).to.equal('pre-task untracked\n');
            expect(git(['diff', '--cached', '--name-only']).trim()).to.include('pre-staged.txt');
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('export const v = 1;\n');
            expect(fs.readFileSync(path.join(repo, 'del-unstaged.ts'), 'utf8')).to.equal('gone unstaged\n');
            expect(fs.existsSync(path.join(repo, 'task-new.txt'))).to.equal(false);
            expect(fs.existsSync(path.join(repo, 'task-staged.txt'))).to.equal(false);
            expect(fs.existsSync(path.join(repo, 'rename-new.ts'))).to.equal(false);
            expect(fs.readFileSync(path.join(repo, 'rename-old.ts'), 'utf8')).to.equal('export const renamed = true;\n');
            expect(fs.readFileSync(path.join(repo, 'app', '[id]', 'page.tsx'), 'utf8')).to.equal('dynamic base\n');
            expect(fs.readFileSync(path.join(repo, 'café résumé.ts'), 'utf8')).to.equal('unicode base\n');
        });

        it('refuses the entire batch when any file has no changes since baseCommit, leaving all other files untouched', async () => {
            fs.writeFileSync(path.join(repo, 'pre-untracked.txt'), 'pre-task\n');
            const baseCommit = await snapshotBaseline();
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'task edit\n');

            const res = fakeRes();
            await endpoint.handleDiscardForTest({
                body: { root: repo, baseCommit, files: ['mod.ts', 'pre-untracked.txt'] },
            }, res);

            expect(res.statusCode).to.equal(500);
            // Nothing was mutated.
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('task edit\n');
            expect(fs.readFileSync(path.join(repo, 'pre-untracked.txt'), 'utf8')).to.equal('pre-task\n');
        });

        it('refuses the entire batch when any file is a nested repository (gitlink), leaving all files untouched', async () => {
            const baseCommit = await snapshotBaseline();
            fs.writeFileSync(path.join(repo, 'mod.ts'), 'task edit\n');
            const nested = path.join(repo, 'vendor', 'sub');
            fs.mkdirSync(nested, { recursive: true });
            execFileSync('git', ['init', '-q'], { cwd: nested });
            execFileSync('git', ['-c', 'user.email=spec@qaap.test', '-c', 'user.name=qaap spec', 'commit', '-q', '--allow-empty', '-m', 'nested'], { cwd: nested });

            const res = fakeRes();
            await endpoint.handleDiscardForTest({
                body: { root: repo, baseCommit, files: ['mod.ts', 'vendor/sub'] },
            }, res);

            expect(res.statusCode).to.equal(500);
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('task edit\n');
            expect(fs.existsSync(path.join(nested, '.git'))).to.equal(true);
        });

        it('handles file-to-directory and directory-to-file replacements cleanly against baseCommit', async () => {
            fs.mkdirSync(path.join(repo, 'dir'));
            fs.writeFileSync(path.join(repo, 'dir', 'inner.ts'), 'inner orig\n');
            git(['add', 'dir']);
            git(['commit', '-qm', 'add dir']);
            const baseCommit = await snapshotBaseline();

            fs.rmSync(path.join(repo, 'mod.ts'));
            fs.mkdirSync(path.join(repo, 'mod.ts'));
            fs.writeFileSync(path.join(repo, 'mod.ts', 'part.ts'), 'part\n');
            fs.rmSync(path.join(repo, 'dir'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'dir'), 'now file\n');

            const res = fakeRes();
            await endpoint.handleDiscardForTest({
                body: { root: repo, baseCommit, files: ['mod.ts', 'mod.ts/part.ts', 'dir', 'dir/inner.ts'] },
            }, res);
            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            expect(fs.readFileSync(path.join(repo, 'mod.ts'), 'utf8')).to.equal('export const v = 1;\n');
            expect(fs.readFileSync(path.join(repo, 'dir', 'inner.ts'), 'utf8')).to.equal('inner orig\n');
        });

        it('chunks 200+ files with baseCommit using only 1 snapshot', async () => {
            const dir = `${'x'.repeat(55)}/${'y'.repeat(55)}`;
            fs.mkdirSync(path.join(repo, dir), { recursive: true });
            for (let i = 0; i < 110; i++) {
                fs.writeFileSync(path.join(repo, dir, `base-${i}.ts`), `orig ${i}\n`);
            }
            git(['add', '-A']);
            git(['commit', '-qm', 'seed 110']);
            const baseCommit = await snapshotBaseline();

            const targets: string[] = [];
            for (let i = 0; i < 110; i++) {
                const rel = `${dir}/base-${i}.ts`;
                fs.writeFileSync(path.join(repo, rel), `task edit ${i}\n`);
                targets.push(rel);
            }
            for (let i = 0; i < 100; i++) {
                const rel = `${dir}/added-${i}.ts`;
                fs.writeFileSync(path.join(repo, rel), `task new ${i}\n`);
                targets.push(rel);
            }

            endpoint.gitCalls.length = 0;
            endpoint.snapshotCount = 0;
            const res = fakeRes();
            await endpoint.handleDiscardForTest({ body: { root: repo, baseCommit, files: targets } }, res);

            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            expect(endpoint.snapshotCount).to.equal(1);
            expect(Math.max(...endpoint.gitCalls.map(args => args.join(' ').length))).to.be.below(20_000);
            expect(git(['status', '--porcelain=v1']).trim()).to.equal('');
        });
    });
});
