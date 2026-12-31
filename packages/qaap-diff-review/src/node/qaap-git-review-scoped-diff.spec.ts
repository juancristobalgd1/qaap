// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';
import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { snapshotWorktreeTree } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';

/** The per-file state `/changes` hands the diff read (see `QaapGitFileDiffState`). */
interface FileState {
    readonly untracked: boolean;
    readonly oldPath?: string;
}

interface FakeResponse {
    statusCode: number;
    status(code: number): FakeResponse;
    json(): FakeResponse;
}

/** Exposes the scoped read next to the full snapshot it must match, and counts how often the scoped path gave up. */
class ScopedDiffEndpoint extends QaapGitReviewEndpoint {
    scopedAttempts = 0;
    scopedFallbacks = 0;
    repoRootForTest: string | undefined;

    protected override async computeScopedBaselineDiff(root: string, baseCommit: string, pathspec: readonly string[]): Promise<string | undefined> {
        const result = await super.computeScopedBaselineDiff(root, baseCommit, pathspec);
        this.scopedAttempts++;
        if (result === undefined) {
            this.scopedFallbacks++;
        }
        return result;
    }

    /** The read `/diff` performs: the scoped diff, or the full snapshot when the scoped diff cannot match. */
    diffForTest(root: string, file: string, baseCommit: string, state: FileState | undefined): Promise<string> {
        return this.computeFileDiffSinceBaseline(root, file, baseCommit, state);
    }

    /** The read before this change: the full worktree snapshot diffed against the baseline, for the path. */
    async fullSnapshotDiffForTest(root: string, file: string, baseCommit: string, state: FileState | undefined): Promise<string> {
        const tree = await this.snapshotTaskTree(root, false);
        const pathspec = state?.oldPath && state.oldPath !== file ? [state.oldPath, file] : [file];
        return this.git(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', baseCommit, tree, '--', ...pathspec]);
    }

    /** The `/changes` read of a task: reuses a recent snapshot, as the endpoint does. */
    changesReadForTest(root: string, baseCommit: string): Promise<QaapGitChangedFile[]> {
        return this.collectChangedFilesSinceBaseline(root, baseCommit, true);
    }

    changedForTest(root: string, baseCommit: string): Promise<QaapGitChangedFile[]> {
        return this.collectChangedFilesSinceBaseline(root, baseCommit, false);
    }

    discardFileForTest(root: string, file: string, baseCommit: string): Promise<void> {
        return this.discardFile(root, file, baseCommit);
    }

    /** `POST /discard-hunk` on the first hunk of `file`, through the endpoint's own handler. */
    async discardFirstHunkForTest(root: string, file: string): Promise<number> {
        this.repoRootForTest = root;
        const res: FakeResponse = {
            statusCode: 200,
            status(code: number): FakeResponse {
                res.statusCode = code;
                return res;
            },
            json(): FakeResponse {
                return res;
            },
        };
        await (this as unknown as { handleHunkAction(req: unknown, res: unknown, mode: 'discard'): Promise<void> })
            .handleHunkAction({ body: { root, file, hunkIndex: 0 } }, res, 'discard');
        return res.statusCode;
    }

    protected override resolveRepositoryBody(): Promise<string | undefined> {
        return Promise.resolve(this.repoRootForTest);
    }

    /** The scoped diff on its own, for the leftover-file check: `undefined` means it gave up. */
    scopedForTest(root: string, baseCommit: string, pathspec: readonly string[]): Promise<string | undefined> {
        return this.computeScopedBaselineDiff(root, baseCommit, pathspec);
    }

    /** Git with `input` on stdin, as `git apply -` gets it. */
    gitStdinForTest(root: string, args: string[], input: string): Promise<string> {
        return this.gitStdin(root, args, input);
    }

    setTenantProcessForTest(tenantProcess: unknown): void {
        (this as unknown as { tenantProcess: unknown }).tenantProcess = tenantProcess;
    }
}

/** Git through the same flags the endpoint uses; `-z` output keeps its NUL separators. */
function gitRaw(repo: string, args: string[], env?: NodeJS.ProcessEnv): string {
    return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024,
    });
}

function git(repo: string, args: string[]): string {
    return gitRaw(repo, args).trim();
}

function createRepo(): string {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-scoped-diff-'));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'spec@qaap.test']);
    git(repo, ['config', 'user.name', 'qaap spec']);
    return repo;
}

function write(repo: string, rel: string, content: string | Buffer): void {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
}

function commitAll(repo: string): void {
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
}

/**
 * The task baseline the way the endpoint takes it: a snapshot of the worktree as it is when the task starts (pre-task
 * dirt included), committed as a parentless commit.
 */
async function baselineOf(repo: string): Promise<string> {
    const tree = await snapshotWorktreeTree(repo, (cwd, args, env) => Promise.resolve(spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
        cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    })).then(result => ({ status: result.status ?? 1, stdout: result.stdout ?? '' })), path.join(repo, '.git'), path.join(repo, '.git', 'index'));
    if (!tree) {
        throw new Error('The baseline snapshot failed.');
    }
    return git(repo, ['commit-tree', tree, '-m', 'task baseline']);
}

/** Every path a read of this repository could name: tracked, untracked (ignored too), baseline, plus `extra`. */
function pathsOf(repo: string, baseCommit: string, extra: readonly string[]): string[] {
    const split = (output: string): string[] => output.split('\0').filter(Boolean);
    return [
        ...split(gitRaw(repo, ['ls-files', '-z', '-c'])),
        ...split(gitRaw(repo, ['ls-files', '-z', '-o'])),
        ...split(gitRaw(repo, ['ls-tree', '-r', '-z', '--name-only', baseCommit])),
        ...extra,
    ];
}

/** Bytes of the repository's real index, or `undefined` when it has none. */
function realIndex(repo: string): string | undefined {
    const file = path.join(repo, '.git', 'index');
    return fs.existsSync(file) ? fs.readFileSync(file).toString('hex') : undefined;
}

/** Temporary index files a scoped or snapshot read could leave in the git directory. */
function leftoverIndexFiles(repo: string): string[] {
    return fs.readdirSync(path.join(repo, '.git')).filter(name => /^qaap-(diff|ckpt|commit)-/.test(name));
}

/**
 * Compares, for every path, the scoped diff with the full-snapshot diff, byte for byte. Returns how many of those reads
 * fell back to the full snapshot. Also checks that the real index is unchanged and that no temporary index is left.
 */
async function compareWithSnapshot(endpoint: ScopedDiffEndpoint, repo: string, baseCommit: string, extra: readonly string[] = []): Promise<number> {
    const indexBefore = realIndex(repo);
    const changed = await endpoint.changedForTest(repo, baseCommit);
    const byPath = new Map(changed.map(file => [file.path, file] as const));
    const paths = [...new Set([
        ...pathsOf(repo, baseCommit, extra),
        ...changed.flatMap(file => file.oldPath ? [file.path, file.oldPath] : [file.path]),
    ])].sort();
    const fallbacksBefore = endpoint.scopedFallbacks;
    for (const file of paths) {
        const change = byPath.get(file);
        const state: FileState | undefined = change ? { untracked: change.status === 'U', ...(change.oldPath ? { oldPath: change.oldPath } : {}) } : undefined;
        const scoped = await endpoint.diffForTest(repo, file, baseCommit, state);
        const full = await endpoint.fullSnapshotDiffForTest(repo, file, baseCommit, state);
        expect(scoped, `diff of ${JSON.stringify(file)} against the full snapshot`).to.equal(full);
    }
    expect(realIndex(repo), 'the real index is unchanged').to.equal(indexBefore);
    expect(leftoverIndexFiles(repo), 'no temporary index is left behind').to.deep.equal([]);
    return endpoint.scopedFallbacks - fallbacksBefore;
}

const MODES: ReadonlyArray<{ readonly label: string; readonly tenant: boolean }> = [
    { label: 'a local backend', tenant: false },
    // The per-tenant backend runs git through the tenant executor, which must carry GIT_INDEX_FILE and write nothing else.
    { label: 'a per-tenant backend (tenant executor)', tenant: true },
];

for (const mode of MODES) {
    describe(`qaap-git-review scoped task diff in ${mode.label}`, function (): void {
        this.timeout(60_000);

        const managedEnv = ['QAAP_TENANT_BACKEND_MODE', 'QAAP_CLOUD_MODE', 'NODE_ENV'] as const;
        let savedEnv: Partial<Record<typeof managedEnv[number], string | undefined>>;
        let endpoint: ScopedDiffEndpoint;
        let repos: string[];
        let spawned: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }>;

        const tenantProcess = {
            spawnArgvPreparedAsync: async (
                file: string,
                args: readonly string[],
                options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ('pipe' | 'ignore')[]; detached?: boolean },
            ) => {
                spawned.push({ file, args, env: options.env });
                return spawn(file, [...args], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: options.stdio, detached: options.detached });
            },
            resolveProcessEnv: (_cwd: string, base: NodeJS.ProcessEnv) => base,
        };

        const repo = (): string => {
            const created = createRepo();
            repos.push(created);
            return created;
        };

        beforeEach(() => {
            savedEnv = {};
            for (const key of managedEnv) {
                savedEnv[key] = process.env[key];
            }
            // Not "hosted" by isQaapHostedEnvironment(); the tenant flag alone decides where git runs.
            process.env.QAAP_CLOUD_MODE = 'local';
            process.env.NODE_ENV = 'development';
            if (mode.tenant) {
                process.env.QAAP_TENANT_BACKEND_MODE = '1';
            } else {
                delete process.env.QAAP_TENANT_BACKEND_MODE;
            }
            spawned = [];
            repos = [];
            endpoint = new ScopedDiffEndpoint();
            if (mode.tenant) {
                endpoint.setTenantProcessForTest(tenantProcess);
            }
        });

        afterEach(() => {
            for (const key of managedEnv) {
                if (savedEnv[key] === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = savedEnv[key];
                }
            }
            for (const created of repos) {
                fs.rmSync(created, { recursive: true, force: true });
            }
        });

        /** The scoped path produced every answer: nothing fell back, so the comparison is about the scoped index. */
        const expectNoFallback = async (root: string, baseCommit: string, extra: readonly string[] = []): Promise<void> => {
            expect(await compareWithSnapshot(endpoint, root, baseCommit, extra)).to.equal(0);
        };

        it('matches the snapshot for a mix of staged, unstaged and staged-then-edited modifications', async () => {
            const root = repo();
            for (const name of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
                write(root, name, `${name}\n`);
            }
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'a.ts', 'a.ts\nstaged\n');
            git(root, ['add', 'a.ts']);
            write(root, 'a.ts', 'a.ts\nstaged\nunstaged\n');
            write(root, 'b.ts', 'b.ts\nunstaged\n');
            write(root, 'c.ts', 'c.ts\nstaged only\n');
            git(root, ['add', 'c.ts']);
            await expectNoFallback(root, base);
        });

        it('keeps pre-task dirt out, and matches the snapshot for untracked files and directories the task creates', async () => {
            const root = repo();
            write(root, 'keep.ts', 'committed\n');
            write(root, 'pre.txt', 'before the task\n');
            commitAll(root);
            write(root, 'keep.ts', 'pre-task dirt in a tracked file\n');
            write(root, 'pre-untracked.txt', 'untracked before the task\n');
            const base = await baselineOf(root);
            write(root, 'pre.txt', 'before the task\ntask edit\n');
            write(root, 'task-new.ts', 'created by the task\n');
            write(root, 'dir/deep/new file.md', '# new\n');
            await expectNoFallback(root, base);
            // Pre-task dirt is part of the baseline: the per-file read shows no change for it.
            expect(await endpoint.diffForTest(root, 'keep.ts', base, undefined)).to.equal('');
            expect(await endpoint.diffForTest(root, 'pre-untracked.txt', base, undefined)).to.equal('');
        });

        it('matches the snapshot for ignored files: untracked ignored files stay out, tracked ignored files count', async () => {
            const root = repo();
            write(root, '.gitignore', '*.log\nbuild/\n');
            write(root, 'tracked.log', 'tracked and ignored\n');
            write(root, 'ok.ts', 'ok\n');
            git(root, ['add', '-A']);
            git(root, ['add', '-f', 'tracked.log']);
            git(root, ['commit', '-qm', 'init']);
            write(root, 'ignored.log', 'ignored before the task\n');
            const base = await baselineOf(root);
            write(root, 'tracked.log', 'tracked and ignored, edited by the task\n');
            write(root, 'ignored.log', 'ignored, edited by the task\n');
            write(root, 'build/out.js', 'ignored directory\n');
            await expectNoFallback(root, base, ['ignored.log', 'build/out.js']);
            expect(await endpoint.diffForTest(root, 'ignored.log', base, undefined)).to.equal('');
            expect(await endpoint.diffForTest(root, 'build/out.js', base, undefined)).to.equal('');
            expect(await endpoint.diffForTest(root, 'tracked.log', base, undefined)).to.contain('edited by the task');
        });

        it('matches the snapshot for deleted files, unstaged and staged', async () => {
            const root = repo();
            write(root, 'gone.ts', 'gone\n');
            write(root, 'staged-gone.ts', 'staged gone\n');
            write(root, 'kept.ts', 'kept\n');
            commitAll(root);
            const base = await baselineOf(root);
            fs.rmSync(path.join(root, 'gone.ts'));
            git(root, ['rm', '-q', 'staged-gone.ts']);
            await expectNoFallback(root, base);
            expect(await endpoint.diffForTest(root, 'staged-gone.ts', base, undefined)).to.contain('-staged gone');
        });

        it('matches the snapshot for renames, with and without an edit, staged and unstaged', async () => {
            const root = repo();
            for (const name of ['old-staged.ts', 'old-unstaged.ts', 'pure-old.ts']) {
                write(root, name, `${name} content that is long enough for rename detection\nline two\nline three\n`);
            }
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['mv', 'old-staged.ts', 'new-staged.ts']);
            write(root, 'new-staged.ts', 'old-staged.ts content that is long enough for rename detection\nline two\nedited\n');
            git(root, ['add', 'new-staged.ts']);
            fs.renameSync(path.join(root, 'old-unstaged.ts'), path.join(root, 'new-unstaged.ts'));
            write(root, 'new-unstaged.ts', 'old-unstaged.ts content that is long enough for rename detection\nline two\nline three\nadded\n');
            git(root, ['mv', 'pure-old.ts', 'pure-new.ts']);
            await expectNoFallback(root, base);
            // The per-file read names the old path too, as `/changes` supplies it for a rename.
            const state = { untracked: false, oldPath: 'old-staged.ts' };
            expect(await endpoint.diffForTest(root, 'new-staged.ts', base, state)).to.equal(await endpoint.fullSnapshotDiffForTest(root, 'new-staged.ts', base, state));
        });

        it('matches the snapshot for a mode change and for symbolic links', async () => {
            const root = repo();
            write(root, 'run.sh', '#!/bin/sh\necho run\n');
            write(root, 'a.ts', 'a\n');
            write(root, 'b.ts', 'b\n');
            write(root, 'c.ts', 'c\n');
            fs.symlinkSync('b.ts', path.join(root, 'tlink'));
            commitAll(root);
            const base = await baselineOf(root);
            fs.chmodSync(path.join(root, 'run.sh'), 0o755);
            fs.symlinkSync('a.ts', path.join(root, 'link-new'));
            fs.rmSync(path.join(root, 'tlink'));
            fs.symlinkSync('c.ts', path.join(root, 'tlink'));
            await expectNoFallback(root, base);
        });

        it('matches the snapshot for binary files, CRLF line endings and .gitattributes filters', async () => {
            const root = repo();
            write(root, '.gitattributes', '*.txt text eol=lf\n*.up filter=up\n');
            git(root, ['config', 'filter.up.clean', 'tr a-z A-Z']);
            git(root, ['config', 'filter.up.smudge', 'cat']);
            write(root, 'bin.dat', Buffer.from([0, 1, 2, 255, 254, 0, 9]));
            write(root, 'crlf.txt', 'one\r\ntwo\r\n');
            write(root, 'filtered.up', 'lower case\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'bin.dat', Buffer.from([0, 7, 2, 255, 0, 0, 9, 1]));
            write(root, 'crlf.txt', 'one\r\ntwo\r\nthree\r\n');
            write(root, 'filtered.up', 'lower case, edited\n');
            write(root, 'new.up', 'new filtered\n');
            write(root, 'new.txt', 'new\r\nlines\r\n');
            await expectNoFallback(root, base);
            expect(await endpoint.diffForTest(root, 'filtered.up', base, undefined)).to.contain('+LOWER CASE, EDITED');
        });

        it('matches the snapshot for names with spaces, Unicode, a leading dash and glob characters', async () => {
            const root = repo();
            // Windows forbids `* ? " < > |` and control characters (a tab) in file names: only the POSIX runs create those.
            const posixOnly = ['star*.ts', 'br[a]cket?.ts', 'tab\tname.ts'];
            const names = [
                'with space.ts', 'café ünï.ts', '数据.ts', '-dash.ts', 'starX.ts', 'bra.ts', 'br[ab].ts',
                ...(process.platform === 'win32' ? [] : posixOnly),
            ];
            for (const name of names) {
                write(root, name, `${name}\n`);
            }
            commitAll(root);
            const base = await baselineOf(root);
            for (const name of names) {
                write(root, name, `${name}\nedited\n`);
            }
            write(root, '-new-dash.ts', 'new\n');
            await expectNoFallback(root, base, names);
            // A bracket class names only the files it matches: `br[ab].ts` is the file itself, not `bra.ts`.
            const bracket = await endpoint.diffForTest(root, 'br[ab].ts', base, undefined);
            expect(bracket).to.contain('diff --git a/br[ab].ts b/br[ab].ts');
            expect(bracket).to.contain('+edited');
            expect(bracket).to.not.contain('diff --git a/bra.ts');
            if (process.platform !== 'win32') {
                // A glob must not reach the file it would match.
                expect(await endpoint.diffForTest(root, 'star*.ts', base, undefined)).to.not.contain('starX.ts');
            }
        });

        it('falls back to the snapshot for a path that was a directory and is now a file, and the reverse', async () => {
            const root = repo();
            write(root, 'was-dir/inner.ts', 'inner\n');
            write(root, 'was-file', 'file\n');
            commitAll(root);
            const base = await baselineOf(root);
            fs.rmSync(path.join(root, 'was-dir'), { recursive: true, force: true });
            write(root, 'was-dir', 'now a file\n');
            fs.rmSync(path.join(root, 'was-file'));
            write(root, 'was-file/inner.ts', 'now a directory\n');
            // The files under the old directory are not requested by name, so their ancestors' .gitattributes are not known
            // up front: the read falls back. The results still match the snapshot.
            expect(await compareWithSnapshot(endpoint, root, base, ['was-dir/inner.ts', 'was-file/inner.ts'])).to.be.greaterThan(0);
        });

        it('falls back to the snapshot for a nested repository and for a submodule, and still matches it', async () => {
            const root = repo();
            write(root, 'a.ts', 'a\n');
            commitAll(root);
            const base = await baselineOf(root);
            // A nested repository with a commit checked out: git refuses to add one without a commit, on base as well.
            write(root, 'nested/inside.ts', 'inside a nested repository\n');
            const nested = path.join(root, 'nested');
            git(nested, ['init', '-q']);
            git(nested, ['config', 'user.email', 'spec@qaap.test']);
            git(nested, ['config', 'user.name', 'qaap spec']);
            git(nested, ['add', '-A']);
            git(nested, ['commit', '-qm', 'nested']);
            git(root, ['update-index', '--add', '--cacheinfo', `160000,${base},sub-mod`]);
            const fallbacks = await compareWithSnapshot(endpoint, root, base, ['nested', 'nested/inside.ts', 'sub-mod']);
            expect(fallbacks).to.be.greaterThan(0);
        });

        it('falls back to the snapshot for a skip-worktree entry and still matches it', async () => {
            const root = repo();
            write(root, 'kept.ts', 'kept\n');
            write(root, 'other.ts', 'other\n');
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['update-index', '--skip-worktree', 'kept.ts']);
            fs.rmSync(path.join(root, 'kept.ts'));
            write(root, 'other.ts', 'other edited\n');
            const fallbacks = await compareWithSnapshot(endpoint, root, base, ['kept.ts']);
            expect(fallbacks).to.be.greaterThan(0);
            expect(await endpoint.diffForTest(root, 'other.ts', base, undefined)).to.contain('+other edited');
        });

        it('falls back to the snapshot for an assume-unchanged entry edited on disk, and still matches it', async () => {
            const root = repo();
            write(root, 'kept.ts', 'kept\n');
            write(root, 'other.ts', 'other\n');
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['update-index', '--assume-unchanged', 'kept.ts']);
            write(root, 'kept.ts', 'kept, edited on disk while assume-unchanged\n');
            write(root, 'other.ts', 'other edited\n');
            const fallbacks = await compareWithSnapshot(endpoint, root, base, ['kept.ts']);
            expect(fallbacks).to.be.greaterThan(0);
        });

        // git reads an ancestor .gitattributes from the index when the worktree copy is missing (skip-worktree or deleted).
        // The scoped index holds neither, so these reads must fall back to the snapshot, which does see them.
        it('falls back when a skip-worktree root .gitattributes sets eol for a CRLF file', async () => {
            const root = repo();
            write(root, '.gitattributes', '* text eol=lf\n');
            write(root, 'crlf.txt', 'a\nb\n');
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['update-index', '--skip-worktree', '.gitattributes']);
            fs.rmSync(path.join(root, '.gitattributes'));
            write(root, 'crlf.txt', 'a\r\nb\r\nc\r\n');
            expect(await compareWithSnapshot(endpoint, root, base, ['.gitattributes'])).to.be.greaterThan(0);
            const full = await endpoint.fullSnapshotDiffForTest(root, 'crlf.txt', base, undefined);
            expect(full, 'the snapshot sees eol=lf from the index').to.contain('+c');
            expect(full).to.not.contain('-b');
        });

        it('falls back when a skip-worktree nested .gitattributes sets eol for a CRLF file in its directory', async () => {
            const root = repo();
            write(root, 'sub/.gitattributes', '* text eol=lf\n');
            write(root, 'sub/crlf.txt', 'a\nb\n');
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['update-index', '--skip-worktree', 'sub/.gitattributes']);
            fs.rmSync(path.join(root, 'sub', '.gitattributes'));
            write(root, 'sub/crlf.txt', 'a\r\nb\r\nc\r\n');
            expect(await compareWithSnapshot(endpoint, root, base, ['sub/.gitattributes'])).to.be.greaterThan(0);
            expect(await endpoint.fullSnapshotDiffForTest(root, 'sub/crlf.txt', base, undefined)).to.not.contain('-b');
        });

        it('falls back when a skip-worktree root .gitattributes names a clean filter', async () => {
            const root = repo();
            git(root, ['config', 'filter.up.clean', 'tr a-z A-Z']);
            git(root, ['config', 'filter.up.smudge', 'cat']);
            write(root, '.gitattributes', '*.up filter=up\n');
            write(root, 'file.up', 'lower\n');
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['update-index', '--skip-worktree', '.gitattributes']);
            fs.rmSync(path.join(root, '.gitattributes'));
            write(root, 'file.up', 'lower\nedited\n');
            expect(await compareWithSnapshot(endpoint, root, base, ['.gitattributes'])).to.be.greaterThan(0);
            expect(await endpoint.fullSnapshotDiffForTest(root, 'file.up', base, undefined)).to.contain('+EDITED');
        });

        it('falls back when a tracked root .gitattributes is deleted from disk', async () => {
            const root = repo();
            write(root, '.gitattributes', '* text eol=lf\n');
            write(root, 'crlf.txt', 'a\nb\n');
            commitAll(root);
            const base = await baselineOf(root);
            fs.rmSync(path.join(root, '.gitattributes'));
            write(root, 'crlf.txt', 'a\r\nb\r\nc\r\n');
            expect(await compareWithSnapshot(endpoint, root, base, ['.gitattributes'])).to.be.greaterThan(0);
        });

        it('keeps a normal tracked .gitattributes on disk on the scoped path', async () => {
            const root = repo();
            write(root, '.gitattributes', '* text eol=lf\n');
            write(root, 'sub/.gitattributes', '*.up filter=up\n');
            write(root, 'crlf.txt', 'a\nb\n');
            write(root, 'sub/crlf.txt', 'a\nb\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'crlf.txt', 'a\r\nb\r\nc\r\n');
            write(root, 'sub/crlf.txt', 'a\r\nb\r\n');
            await expectNoFallback(root, base);
        });

        it('keeps an untracked .gitattributes created by the task on the scoped path', async () => {
            const root = repo();
            write(root, 'crlf.txt', 'a\nb\n');
            write(root, 'sub/keep.txt', 'k\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, '.gitattributes', '* text eol=lf\n');
            write(root, 'sub/.gitattributes', '* text eol=lf\n');
            write(root, 'crlf.txt', 'a\r\nb\r\nc\r\n');
            write(root, 'sub/crlf.txt', 'a\r\nb\r\n');
            await expectNoFallback(root, base);
        });

        it('keeps a requested .gitattributes itself on the scoped path', async () => {
            const root = repo();
            write(root, '.gitattributes', '* text eol=lf\n');
            write(root, 'crlf.txt', 'a\nb\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, '.gitattributes', '* text eol=crlf\n');
            await expectNoFallback(root, base);
        });

        it('keeps a skip-worktree .gitignore on the scoped path: ignore rules come from the real index in both reads', async () => {
            const root = repo();
            write(root, '.gitignore', '*.log\n');
            write(root, 'ok.ts', 'ok\n');
            commitAll(root);
            const base = await baselineOf(root);
            git(root, ['update-index', '--skip-worktree', '.gitignore']);
            fs.rmSync(path.join(root, '.gitignore'));
            write(root, 'ignored.log', 'ignored\n');
            write(root, 'ok.ts', 'ok edited\n');
            // `.gitignore` itself is skip-worktree and falls back, as it should; the two files under test must not.
            const before = endpoint.scopedFallbacks;
            for (const file of ['ok.ts', 'ignored.log']) {
                expect(await endpoint.diffForTest(root, file, base, undefined)).to.equal(await endpoint.fullSnapshotDiffForTest(root, file, base, undefined));
            }
            expect(endpoint.scopedFallbacks - before).to.equal(0);
            expect(await endpoint.diffForTest(root, 'ignored.log', base, undefined)).to.equal('');
        });

        it('matches the snapshot in an unborn repository whose baseline is a commit made outside its branch', async () => {
            const root = repo();
            write(root, 'a.ts', 'a\n');
            write(root, 'b.ts', 'b\n');
            git(root, ['add', '-A']);
            const base = await baselineOf(root);
            write(root, 'a.ts', 'a edited\n');
            write(root, 'new.ts', 'new\n');
            await expectNoFallback(root, base);
            expect(() => git(root, ['rev-parse', '--verify', '-q', 'HEAD']), 'HEAD stays unborn').to.throw();
        });

        it('matches the snapshot for an intent-to-add file', async () => {
            const root = repo();
            write(root, 'a.ts', 'a\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'intent.ts', 'intent to add\n');
            git(root, ['add', '-N', 'intent.ts']);
            write(root, 'a.ts', 'a edited\n');
            await expectNoFallback(root, base);
        });

        it('reads a file edited between two requests as it is at each request', async () => {
            const root = repo();
            write(root, 'a.ts', 'a\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'a.ts', 'version one\n');
            const first = await endpoint.diffForTest(root, 'a.ts', base, undefined);
            write(root, 'a.ts', 'version two\n');
            const second = await endpoint.diffForTest(root, 'a.ts', base, undefined);
            expect(first).to.contain('+version one');
            expect(second).to.contain('+version two');
            await expectNoFallback(root, base);
        });

        it('gives up on the scoped index and removes its temporary index when git fails', async () => {
            const root = repo();
            write(root, 'a.ts', 'a\n');
            commitAll(root);
            write(root, 'a.ts', 'a edited\n');
            const missing = '0'.repeat(40);
            expect(await endpoint.scopedForTest(root, missing, ['a.ts'])).to.equal(undefined);
            expect(leftoverIndexFiles(root)).to.deep.equal([]);
        });

        it('keeps the baseline diff of a discarded file visible to the next /changes read at once', async () => {
            const root = repo();
            write(root, 'a.ts', 'a\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'task-created.ts', 'created by the task\n');
            expect((await endpoint.changesReadForTest(root, base)).map(file => file.path)).to.include('task-created.ts');
            await endpoint.discardFileForTest(root, 'task-created.ts', base);
            expect((await endpoint.changesReadForTest(root, base)).map(file => file.path)).to.not.include('task-created.ts');
        });

        it('keeps a discarded hunk visible to the next /changes read at once', async () => {
            const root = repo();
            write(root, 'a.ts', 'one\n');
            commitAll(root);
            const base = await baselineOf(root);
            write(root, 'a.ts', 'one\ntask edit\n');
            expect((await endpoint.changesReadForTest(root, base)).map(file => file.path)).to.include('a.ts');
            expect(await endpoint.discardFirstHunkForTest(root, 'a.ts')).to.equal(200);
            expect(fs.readFileSync(path.join(root, 'a.ts'), 'utf8')).to.equal('one\n');
            expect((await endpoint.changesReadForTest(root, base)).map(file => file.path)).to.not.include('a.ts');
        });

        it('rejects with git\'s own error, and no uncaught EPIPE, when git exits before reading a large input', async () => {
            const root = repo();
            const uncaught: unknown[] = [];
            const onUncaught = (error: unknown): void => {
                uncaught.push(error);
            };
            process.on('uncaughtException', onUncaught);
            try {
                // `not-a-git-command` exits at once without reading stdin, so writing 8 MB to it fails with EPIPE.
                const outcome = await endpoint.gitStdinForTest(root, ['not-a-git-command'], 'x'.repeat(8 * 1024 * 1024)).then(
                    () => undefined,
                    (error: unknown) => error as Error & { stderr?: string },
                );
                // Let a late write error reach the process before the listener is removed.
                await new Promise(resolve => setTimeout(resolve, 100));
                expect(outcome, 'git\'s failure is reported').to.be.instanceOf(Error);
                expect(`${outcome?.message ?? ''}${outcome?.stderr ?? ''}`).to.contain('not a git command');
                expect(uncaught, 'no uncaught error from the stdin write').to.deep.equal([]);
            } finally {
                process.off('uncaughtException', onUncaught);
            }
        });

        if (mode.tenant) {
            it('passes GIT_INDEX_FILE to the tenant executor and only removes the temporary index it made', async () => {
                const root = repo();
                write(root, 'a.ts', 'a\n');
                commitAll(root);
                const base = await baselineOf(root);
                write(root, 'a.ts', 'a edited\n');
                spawned = [];
                await expectNoFallback(root, base);
                // The scoped read's own git calls are the ones whose index is named qaap-diff-*; the snapshot's are qaap-ckpt-*.
                const scopedCalls = spawned.filter(call => {
                    const indexFile = call.env.GIT_INDEX_FILE;
                    return indexFile !== undefined && path.basename(indexFile).startsWith('qaap-diff-');
                });
                expect(scopedCalls.some(call => call.args.includes('update-index')), 'the scoped index is seeded through the tenant executor').to.equal(true);
                for (const call of scopedCalls) {
                    expect(call.env.GIT_INDEX_FILE, `${call.args.join(' ')}`).to.match(/[/\\]\.git[/\\]qaap-diff-[^/\\]+\.index$/);
                }
                expect(spawned.filter(call => call.file === 'rm').length).to.be.greaterThan(0);
            });
        }
    });
}
