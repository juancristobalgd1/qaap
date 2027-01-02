// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { snapshotWorktreeTree } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import { splitQaapGitFileActionBatches } from '@theia/qaap-shared-core/lib/browser/qaap-git-file-action-batches';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';

const GITLINK_MODE = '160000';

/** A selection of paths, or `'changed'` for the list the Changes view would send (every changed path). */
type Selection = readonly string[] | 'changed';
type Setup = (repo: string, outside: string) => void;

interface Scenario {
    readonly name: string;
    readonly unborn?: boolean;
    readonly before?: Setup;
    readonly task: Setup;
    readonly selections?: readonly Selection[];
    /** Checked on the batch alone, instead of compared with the loop (see {@link DirectCheck}). */
    readonly direct?: readonly DirectCheck[];
    /** Why the scenario cannot run on Windows; it is then reported as skipped there. */
    readonly windowsSkip?: string;
}

/**
 * A run whose loop outcome depends on git itself (its refusals, its error messages, its glob matching), so it is not
 * compared: the batch is checked against what it must do. `before` and `after` are the captured states.
 */
interface DirectCheck {
    readonly label: string;
    readonly reason: string;
    readonly check: (before: readonly string[], after: readonly string[], status: number) => void;
}

/** Index entries that the run added or changed, as paths. */
function indexChangedPaths(before: readonly string[], after: readonly string[]): string[] {
    return after.filter(line => line.startsWith('index ') && !before.includes(line)).map(line => line.split('\t')[1]);
}

interface RepoContext {
    readonly base: string;
    readonly repo: string;
    readonly outside: string;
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
    status(code: number): FakeRes {
        this.statusCode = code;
        return this;
    },
    json(payload: unknown): FakeRes {
        this.body = payload;
        return this;
    },
});

const BASE_FILES: Readonly<Record<string, string>> = {
    'README.md': 'readme\n',
    'mod.ts': 'export const v = 1;\n',
    'del-unstaged.ts': 'gone unstaged\n',
    'del-staged.ts': 'gone staged\n',
    'rename-old.ts': 'export const renamed = true;\n',
    'copy-src.ts': 'export const copied = true;\n',
    'dir/inner.ts': 'inner\n',
    'dir/other.ts': 'other\n',
    'app/[id]/page.tsx': 'dynamic\n',
    'app/i/page.tsx': 'static\n',
    'file with spaces.ts': 'spaces\n',
    'café résumé.ts': 'accents\n',
    '-dash.ts': 'dash\n',
    'd/a': 'A\n',
    'd/b': 'B\n',
};

const RENAME_SELECTIONS: readonly Selection[] = [
    'changed',
    ['rename-new.ts'],
    ['rename-old.ts'],
    ['rename-old.ts', 'rename-new.ts'],
    ['rename-new.ts', 'rename-old.ts'],
    ['rename-old.ts', 'mod.ts'],
];
const SYMLINK_SELECTIONS: readonly Selection[] = ['changed', ['d', 'd/a', 'd/b'], ['d/a'], ['d']];

/** A request for a path below a link it does not name is refused whole: nothing changes. What the loop did there is git's own. */
const refusedBelowLink = (label: string): DirectCheck => ({
    label,
    reason: 'the link is not named, so the batch refuses the request (400) before git runs; the loop restored or staged '
        + 'below the link with git\'s own behaviour, which differs between git versions',
    check: (before, after, status) => {
        expect(status).to.equal(400);
        expect(after).to.deep.equal(before);
    },
});

const SYMLINK_FIELDS: Pick<Scenario, 'selections' | 'direct' | 'windowsSkip'> = {
    selections: SYMLINK_SELECTIONS,
    direct: [refusedBelowLink('stage [d/a]'), refusedBelowLink('discard [d/a]'), refusedBelowLink('discard+baseCommit [d/a]')],
    windowsSkip: 'creating a symbolic link needs a privilege on Windows',
};

/** Fixed commit dates: the same commands then give the same ids in both repositories (a gitlink records one). */
const COMMIT_DATE = '2026-01-01T00:00:00Z';

function git(cwd: string, args: string[]): string {
    return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null',
        '-c', 'user.email=spec@qaap.test', '-c', 'user.name=qaap spec', ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_DATE: COMMIT_DATE, GIT_COMMITTER_DATE: COMMIT_DATE },
    });
}

function gitOrUndefined(cwd: string, args: string[]): string | undefined {
    try {
        return git(cwd, args).trim() || undefined;
    } catch {
        return undefined;
    }
}

function write(repo: string, relative: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(repo, relative)), { recursive: true });
    fs.writeFileSync(path.join(repo, relative), content);
}

function createRepo(unborn: boolean): RepoContext {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-diff-'));
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(repo);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'a'), 'outside a\n');
    fs.writeFileSync(path.join(outside, 'b'), 'outside b\n');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'do not touch\n');
    git(repo, ['init', '-q']);
    if (!unborn) {
        for (const [relative, content] of Object.entries(BASE_FILES)) {
            write(repo, relative, content);
        }
        git(repo, ['add', '-A']);
        git(repo, ['commit', '-qm', 'init']);
    }
    return { base, repo, outside };
}

async function snapshotBaseline(repo: string): Promise<string> {
    const tree = await snapshotWorktreeTree(
        repo,
        async (cwd, args, env) => ({ status: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }) }),
        path.join(repo, '.git'),
    );
    if (!tree) {
        throw new Error('snapshot failed');
    }
    return git(repo, ['commit-tree', tree, '-m', 'baseline']).trim();
}

/** Every entry below `root` with its kind and content digest; a `.git` is recorded by name only. */
function walk(root: string, skipTopGit: boolean): string[] {
    const out: string[] = [];
    const visit = (dir: string): void => {
        for (const name of fs.readdirSync(dir).sort()) {
            const full = path.join(dir, name);
            const relative = path.relative(root, full).split(path.sep).join('/');
            if (name === '.git') {
                if (!(skipTopGit && dir === root)) {
                    out.push(`${relative} (git)`);
                }
                continue;
            }
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) {
                out.push(`${relative} -> ${fs.readlinkSync(full)}`);
            } else if (stat.isDirectory()) {
                out.push(`${relative}/`);
                visit(full);
            } else {
                out.push(`${relative} ${createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`);
            }
        }
    };
    visit(root);
    return out;
}

function captureState(context: RepoContext): string[] {
    const lines: string[] = [];
    for (const entry of git(context.repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0')) {
        if (entry) {
            lines.push(`status ${entry}`);
        }
    }
    for (const entry of git(context.repo, ['ls-files', '-s', '-z']).split('\0')) {
        if (entry) {
            lines.push(`index ${entry}`);
        }
    }
    lines.push(`head-tree ${gitOrUndefined(context.repo, ['rev-parse', '--verify', '-q', 'HEAD^{tree}']) ?? 'none'}`);
    for (const entry of walk(context.repo, true)) {
        lines.push(`worktree ${entry}`);
    }
    for (const entry of walk(context.outside, false)) {
        lines.push(`outside ${entry}`);
    }
    // Each repository has its own temporary directory, which a symbolic link records in its target.
    return lines.map(line => line.split(context.base).join('<base>'));
}

function lineDifference(legacy: readonly string[], batch: readonly string[]): string[] {
    const legacySet = new Set(legacy);
    const batchSet = new Set(batch);
    return [
        ...legacy.filter(line => !batchSet.has(line)).map(line => `legacy only: ${line}`),
        ...batch.filter(line => !legacySet.has(line)).map(line => `batch only: ${line}`),
    ];
}

/**
 * The origin/master per-file loop, copied as it was (`handleStage`, `discardFile`, `discardFileToBaseline`), next to the
 * batch handlers of this change. Only the loop is copied: its helpers are the endpoint's own, unchanged on both sides.
 */
class DifferentialEndpoint extends QaapGitReviewEndpoint {
    protected currentRoot = '';

    protected override resolveRepositoryBody(): Promise<string | undefined> {
        return Promise.resolve(this.currentRoot);
    }

    async listChanged(root: string, baseCommit: string | undefined): Promise<string[]> {
        const files = baseCommit ? await this.collectChangedFilesSinceBaseline(root, baseCommit) : await this.collectChangedFiles(root);
        return files.map(file => file.path);
    }

    async legacyStage(root: string, files: readonly string[]): Promise<number> {
        try {
            for (const file of files) {
                await this.git(root, ['add', '--', file]);
            }
            return 200;
        } catch {
            return 500;
        }
    }

    async legacyDiscard(root: string, files: readonly string[], baseCommit: string | undefined): Promise<number> {
        try {
            for (const file of files) {
                if (baseCommit) {
                    await this.legacyDiscardFileToBaseline(root, file, baseCommit);
                } else {
                    await this.legacyDiscardFile(root, file);
                }
            }
            return 200;
        } catch {
            return 500;
        }
    }

    protected async legacyDiscardFile(root: string, file: string): Promise<void> {
        const status = await this.readFileStatus(root, file);
        if (status?.indexStatus === '?') {
            await this.removeUntrackedPath(root, file);
        } else if (status) {
            const paths = status.oldPath ? [file, status.oldPath] : [file];
            try {
                await this.git(root, ['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths]);
            } catch {
                await this.git(root, ['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '--', ...paths]);
                for (const candidate of paths) {
                    await this.removeUntrackedPath(root, candidate);
                }
            }
        }
    }

    protected async legacyDiscardFileToBaseline(root: string, file: string, baseCommit: string): Promise<void> {
        const tree = await this.snapshotTaskTree(root, false);
        const changed = await this.diffTaskTree(root, baseCommit, tree);
        const entry = changed.find(candidate => candidate.path === file || candidate.oldPath === file);
        if (!entry) {
            throw new Error('This file has no changes since the task started.');
        }
        const paths = entry.oldPath ? [entry.path, entry.oldPath] : [entry.path];
        for (const candidate of paths) {
            const [baseline, current] = await Promise.all([
                this.lsTreeEntry(root, baseCommit, candidate),
                this.lsTreeEntry(root, tree, candidate),
            ]);
            if (baseline?.mode === GITLINK_MODE || current?.mode === GITLINK_MODE) {
                throw new Error(`"${candidate}" is a nested repository; discard its changes inside it.`);
            }
        }
        try {
            for (const candidate of paths) {
                if (await this.existsAtCommit(root, baseCommit, candidate)) {
                    await this.git(root, ['--literal-pathspecs', 'restore', `--source=${baseCommit}`, '--worktree', '--', candidate]);
                } else {
                    await this.git(root, ['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '--quiet', '--', candidate]);
                    await this.removeUntrackedPath(root, candidate);
                }
            }
        } finally {
            this.invalidateTaskSnapshot(root);
        }
    }

    async batchStage(root: string, files: readonly string[]): Promise<number> {
        return this.runHandler('handleStage', root, { root, files: [...files] });
    }

    async batchDiscard(root: string, files: readonly string[], baseCommit: string | undefined): Promise<number> {
        return this.runHandler('handleDiscard', root, { root, files: [...files], ...(baseCommit ? { baseCommit } : {}) });
    }

    protected async runHandler(name: 'handleStage' | 'handleDiscard', root: string, body: object): Promise<number> {
        this.currentRoot = root;
        const res = fakeRes();
        await (this as unknown as Record<string, (req: unknown, res: unknown) => Promise<void>>)[name]({ body }, res);
        return res.statusCode;
    }
}

async function prepare(context: RepoContext, scenario: Scenario, withBaseline: boolean): Promise<string | undefined> {
    scenario.before?.(context.repo, context.outside);
    const baseCommit = withBaseline ? await snapshotBaseline(context.repo) : undefined;
    scenario.task(context.repo, context.outside);
    return baseCommit;
}

/** Runs one stage or discard both ways on identical repositories and returns what differs, one line per difference. */
async function compare(scenario: Scenario, op: 'stage' | 'discard', withBaseline: boolean, selection: Selection): Promise<string[]> {
    const legacyContext = createRepo(!!scenario.unborn);
    const batchContext = createRepo(!!scenario.unborn);
    try {
        const legacy = new DifferentialEndpoint();
        const batch = new DifferentialEndpoint();
        const legacyBase = await prepare(legacyContext, scenario, withBaseline);
        const batchBase = await prepare(batchContext, scenario, withBaseline);
        const files = selection === 'changed' ? await legacy.listChanged(legacyContext.repo, legacyBase) : [...selection];
        let legacyStatus: number;
        let batchStatus: number;
        if (op === 'stage') {
            legacyStatus = await legacy.legacyStage(legacyContext.repo, files);
            batchStatus = await batch.batchStage(batchContext.repo, files);
        } else {
            legacyStatus = await legacy.legacyDiscard(legacyContext.repo, files, legacyBase);
            batchStatus = await batch.batchDiscard(batchContext.repo, files, batchBase);
        }
        const differences = lineDifference(captureState(legacyContext), captureState(batchContext));
        if (legacyStatus !== batchStatus) {
            differences.unshift(`response: legacy ${legacyStatus}, batch ${batchStatus}`);
        }
        return differences;
    } finally {
        fs.rmSync(legacyContext.base, { recursive: true, force: true });
        fs.rmSync(batchContext.base, { recursive: true, force: true });
    }
}

/** Runs one stage or discard through the batch alone, and returns the state before and after it. */
async function runBatchOnly(scenario: Scenario, op: 'stage' | 'discard', withBaseline: boolean, selection: Selection): Promise<{
    before: string[];
    after: string[];
    status: number;
}> {
    const context = createRepo(!!scenario.unborn);
    try {
        const endpoint = new DifferentialEndpoint();
        const baseCommit = await prepare(context, scenario, withBaseline);
        const files = selection === 'changed' ? await endpoint.listChanged(context.repo, baseCommit) : [...selection];
        const before = captureState(context);
        const status = op === 'stage'
            ? await endpoint.batchStage(context.repo, files)
            : await endpoint.batchDiscard(context.repo, files, baseCommit);
        return { before, after: captureState(context), status };
    } finally {
        fs.rmSync(context.base, { recursive: true, force: true });
    }
}

const SCENARIOS: readonly Scenario[] = [
    { name: 'modified', task: repo => write(repo, 'mod.ts', 'changed\n') },
    { name: 'deleted unstaged', task: repo => fs.rmSync(path.join(repo, 'del-unstaged.ts')) },
    {
        name: 'deleted staged',
        task: repo => git(repo, ['rm', '-q', 'del-staged.ts']),
        direct: [{
            label: 'stage [changed list]',
            reason: 'the loop fails on the already-staged deletion ("did not match", git\'s message); the batch skips that path',
            check: (before, after, status) => {
                // The deletion is already staged before the request, so the batch has nothing left to stage.
                expect(status).to.equal(200);
                expect(after).to.deep.equal(before);
            },
        }],
    },
    {
        name: 'partially staged',
        task: repo => {
            write(repo, 'mod.ts', 'staged\n');
            git(repo, ['add', 'mod.ts']);
            write(repo, 'mod.ts', 'worktree\n');
        },
    },
    {
        name: 'added staged',
        task: repo => {
            write(repo, 'new-staged.ts', 'n\n');
            git(repo, ['add', 'new-staged.ts']);
        },
    },
    {
        name: 'added then modified',
        task: repo => {
            write(repo, 'new-am.ts', 'one\n');
            git(repo, ['add', 'new-am.ts']);
            write(repo, 'new-am.ts', 'two\n');
        },
        direct: [{
            label: 'discard+baseCommit [changed list]',
            reason: 'the loop runs git rm --cached without -f, which refuses a file whose index differs from both HEAD and the worktree',
            check: (_before, after, status) => {
                expect(status).to.equal(200);
                expect(after.filter(line => line.includes('new-am.ts'))).to.deep.equal([]);
            },
        }],
    },
    { name: 'renamed staged', task: repo => git(repo, ['mv', 'rename-old.ts', 'rename-new.ts']), selections: RENAME_SELECTIONS },
    {
        name: 'renamed unstaged',
        task: repo => fs.renameSync(path.join(repo, 'rename-old.ts'), path.join(repo, 'rename-new.ts')),
        selections: RENAME_SELECTIONS,
    },
    {
        name: 'copied',
        task: repo => {
            write(repo, 'copy-dst.ts', 'export const copied = true;\n');
            git(repo, ['add', 'copy-dst.ts']);
        },
    },
    {
        name: 'untracked directory',
        task: repo => {
            write(repo, 'newdir/x.ts', 'x\n');
            write(repo, 'newdir/deep/y.ts', 'y\n');
        },
    },
    {
        name: 'file replaced by directory',
        task: repo => {
            fs.rmSync(path.join(repo, 'mod.ts'));
            write(repo, 'mod.ts/part.ts', 'part\n');
        },
    },
    {
        name: 'directory replaced by file',
        task: repo => {
            fs.rmSync(path.join(repo, 'dir'), { recursive: true });
            write(repo, 'dir', 'now a file\n');
        },
    },
    {
        name: 'names with spaces',
        task: repo => {
            write(repo, 'file with spaces.ts', 'x\n');
            write(repo, 'new file with spaces.ts', 'y\n');
        },
    },
    {
        name: 'accents',
        task: repo => {
            write(repo, 'café résumé.ts', 'x\n');
            write(repo, 'naïve ßü.ts', 'y\n');
        },
    },
    {
        name: 'leading dash',
        task: repo => {
            write(repo, '-dash.ts', 'x\n');
            write(repo, '-new.ts', 'y\n');
        },
    },
    {
        name: 'glob characters',
        task: repo => {
            write(repo, 'app/[id]/page.tsx', 'x\n');
            write(repo, 'star*.ts', 'y\n');
            write(repo, 'app/i/page.tsx', 'neighbour\n');
        },
        selections: [['app/[id]/page.tsx'], ['star*.ts'], 'changed'],
        // '*' is not a valid file name character on Windows.
        windowsSkip: '"*" is not allowed in a file name on Windows',
        direct: [
            {
                label: 'stage [app/[id]/page.tsx]',
                // The loop's git add takes the path as a glob (no --literal-pathspecs), so `[id]` also matches the
                // neighbour app/i/page.tsx. Whether git does that depends on its version, so the batch is checked directly.
                reason: 'the loop stages the path as a glob, and whether git matches the neighbour app/i/page.tsx depends on its version; the batch stages only the requested path',
                check: (before, after, status) => {
                    expect(status).to.equal(200);
                    expect(indexChangedPaths(before, after)).to.deep.equal(['app/[id]/page.tsx']);
                },
            },
            {
                label: 'stage [star*.ts]',
                reason: 'the batch stages only the requested path, as the glob form would for this name',
                check: (before, after, status) => {
                    expect(status).to.equal(200);
                    expect(indexChangedPaths(before, after)).to.deep.equal(['star*.ts']);
                },
            },
        ],
    },
    {
        name: 'nested repository',
        task: repo => {
            write(repo, 'mod.ts', 'x\n');
            const nested = path.join(repo, 'vendor', 'sub');
            fs.mkdirSync(nested, { recursive: true });
            git(nested, ['init', '-q']);
            write(nested, 'inner.txt', 'x\n');
            git(nested, ['add', '-A']);
            git(nested, ['commit', '-qm', 'nested']);
        },
    },
    {
        name: 'pre-task dirt and a task edit',
        before: repo => write(repo, 'README.md', 'pre-task\n'),
        task: repo => write(repo, 'mod.ts', 'task\n'),
    },
    {
        name: 'unborn repository',
        unborn: true,
        task: repo => {
            write(repo, 'a.ts', 'a\n');
            write(repo, 'b.ts', 'b\n');
            git(repo, ['add', 'b.ts']);
            write(repo, 'c.ts', 'c\n');
            git(repo, ['add', 'c.ts']);
            write(repo, 'c.ts', 'c2\n');
        },
        direct: [{
            label: 'discard [changed list]',
            reason: 'the loop stops at the AM file (git rm --cached without -f) and leaves the files after it',
            check: (_before, after, status) => {
                expect(status).to.equal(200);
                expect(after.filter(line => !line.startsWith('head-tree') && !line.startsWith('outside '))).to.deep.equal([]);
            },
        }],
    },
    {
        name: 'symlink replaces directory',
        task: repo => {
            fs.rmSync(path.join(repo, 'd'), { recursive: true });
            fs.symlinkSync('../outside', path.join(repo, 'd'), 'dir');
        },
        ...SYMLINK_FIELDS,
    },
    {
        name: 'symlink staged replaces directory',
        task: repo => {
            fs.rmSync(path.join(repo, 'd'), { recursive: true });
            fs.symlinkSync('../outside', path.join(repo, 'd'), 'dir');
            git(repo, ['add', '--', 'd']);
        },
        ...SYMLINK_FIELDS,
    },
];

/**
 * What the batch does differently from the origin/master per-file loop, by scenario, as each comparison prints it. The
 * batch is stricter where one invalid path refuses the whole request, and otherwise finishes what the loop left undone.
 */
const KNOWN_DIFFERENCES: Readonly<Record<string, { readonly reason: string; readonly differences: readonly string[] }>> = {
    'renamed staged': {
        reason: 'the loop stops with 500 on the second side of a rename the first one restored (no changes left); '
            + 'the batch restores the pair once. [old, mod.ts]: mod.ts has no change, so the batch is stricter and '
            + 'discards nothing, while the loop discarded the rename first',
        differences: [
            'discard+baseCommit [rename-old.ts, rename-new.ts]: response: legacy 500, batch 200',
            'discard+baseCommit [rename-new.ts, rename-old.ts]: response: legacy 500, batch 200',
            'discard+baseCommit [rename-old.ts, mod.ts]: legacy only: status D  rename-old.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: legacy only: status ?? rename-old.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: legacy only: worktree rename-old.ts cace2b3b4ba6daf31a49dd1cb521d24b7cb65aa7',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: status R  rename-new.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: status rename-old.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: index 100644 4009f0ea3aae3d10e6b30f600b37da26f074fd7c 0\trename-new.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: worktree rename-new.ts cace2b3b4ba6daf31a49dd1cb521d24b7cb65aa7',
        ],
    },
    'renamed unstaged': {
        reason: 'as for the staged rename: the loop stops with 500 on the second side; [old, mod.ts] is refused whole by the batch, the loop discarded part first',
        differences: [
            'discard+baseCommit [rename-old.ts, rename-new.ts]: response: legacy 500, batch 200',
            'discard+baseCommit [rename-new.ts, rename-old.ts]: response: legacy 500, batch 200',
            'discard+baseCommit [rename-old.ts, mod.ts]: legacy only: worktree rename-old.ts cace2b3b4ba6daf31a49dd1cb521d24b7cb65aa7',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: status  D rename-old.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: status ?? rename-new.ts',
            'discard+baseCommit [rename-old.ts, mod.ts]: batch only: worktree rename-new.ts cace2b3b4ba6daf31a49dd1cb521d24b7cb65aa7',
        ],
    },
    'file replaced by directory': {
        reason: 'the loop stops with 500 on the path the first one already restored; same final state',
        differences: ['discard+baseCommit [changed list]: response: legacy 500, batch 200'],
    },
    'directory replaced by file': {
        reason: 'the loop stops with 500 on the path the first one already restored; same final state',
        differences: ['discard+baseCommit [changed list]: response: legacy 500, batch 200'],
    },
    'nested repository': {
        reason: 'batch is stricter: the nested repository refuses the whole batch, so mod.ts keeps its task edit; '
            + 'the loop had discarded mod.ts before it reached the nested repository',
        differences: [
            'discard+baseCommit [changed list]: legacy only: worktree mod.ts 4d00cdba90a9b63dcf64b652507367603e866beb',
            'discard+baseCommit [changed list]: batch only: status  M mod.ts',
            'discard+baseCommit [changed list]: batch only: worktree mod.ts 6fcf9dfbd479ed82697fee719b9f8c610a11ff2a',
        ],
    },
};

describe('qaap-git-review-endpoint differential: batch stage/discard against the origin/master per-file loop', function (): void {
    this.timeout(120_000);

    for (const scenario of SCENARIOS) {
        const skipped = process.platform === 'win32' ? scenario.windowsSkip : undefined;
        it(`${scenario.name}: ends in the same state as the per-file loop${skipped ? ` (skipped on Windows: ${skipped})` : ''}`, async function (): Promise<void> {
            if (skipped) {
                this.skip();
            }
            const selections = scenario.selections ?? ['changed'];
            const runs: Array<{ op: 'stage' | 'discard'; withBaseline: boolean }> = [{ op: 'stage', withBaseline: false }, { op: 'discard', withBaseline: false }];
            if (!scenario.unborn) {
                runs.push({ op: 'discard', withBaseline: true });
            }
            const differences: string[] = [];
            for (const run of runs) {
                for (const selection of selections) {
                    const label = `${run.op}${run.withBaseline ? '+baseCommit' : ''} [${selection === 'changed' ? 'changed list' : selection.join(', ')}]`;
                    const direct = scenario.direct?.find(candidate => candidate.label === label);
                    if (direct) {
                        const result = await runBatchOnly(scenario, run.op, run.withBaseline, selection);
                        direct.check(result.before, result.after, result.status);
                        continue;
                    }
                    for (const line of await compare(scenario, run.op, run.withBaseline, selection)) {
                        differences.push(`${label}: ${line}`);
                    }
                }
            }
            expect(differences).to.deep.equal(KNOWN_DIFFERENCES[scenario.name]?.differences ?? []);
        });
    }
});

describe('qaap-git-review-endpoint: symlink parents and batches', function (): void {
    this.timeout(120_000);

    for (const scenario of SCENARIOS.filter(candidate => candidate.name.startsWith('symlink'))) {
        for (const withBaseline of [false, true]) {
            const skipped = process.platform === 'win32' ? scenario.windowsSkip : undefined;
            const title = `${scenario.name}${withBaseline ? ', with baseCommit' : ''}: discards nothing outside the repository`;
            it(`${title}${skipped ? ` (skipped on Windows: ${skipped})` : ''}`, async function (): Promise<void> {
                if (skipped) {
                    this.skip();
                }
                const context = createRepo(false);
                try {
                    const endpoint = new DifferentialEndpoint();
                    const baseCommit = await prepare(context, scenario, withBaseline);
                    const outsideBefore = walk(context.outside, false);
                    const files = await endpoint.listChanged(context.repo, baseCommit);
                    await endpoint.batchDiscard(context.repo, files, baseCommit);
                    expect(walk(context.outside, false)).to.deep.equal(outsideBefore);
                    expect(fs.readFileSync(path.join(context.outside, 'a'), 'utf8')).to.equal('outside a\n');
                } finally {
                    fs.rmSync(context.base, { recursive: true, force: true });
                }
            });
        }
    }

    it('a discard sent in batches, with a rename listed on both sides, ends in the same state as one request', async () => {
        const paths = Array.from({ length: 1500 }, (_, index) => `batch/${'deep-folder/'.repeat(6)}file-${index}.ts`);
        const prepareMany = async (context: RepoContext): Promise<string> => {
            for (const relative of paths) {
                write(context.repo, relative, 'before\n');
            }
            git(context.repo, ['add', '-A']);
            git(context.repo, ['commit', '-qm', 'many']);
            const baseCommit = await snapshotBaseline(context.repo);
            for (const relative of paths) {
                write(context.repo, relative, 'task\n');
            }
            git(context.repo, ['mv', 'rename-old.ts', 'rename-new.ts']);
            return baseCommit;
        };
        const single = createRepo(false);
        const batched = createRepo(false);
        try {
            const singleEndpoint = new DifferentialEndpoint();
            const batchedEndpoint = new DifferentialEndpoint();
            const singleBase = await prepareMany(single);
            const batchedBase = await prepareMany(batched);
            const listed = await singleEndpoint.listChanged(single.repo, singleBase);
            const files = [...listed.slice(0, 700), 'rename-old.ts', ...listed.slice(700)];
            const renamedFrom = new Map([['rename-new.ts', 'rename-old.ts']]);
            const batches = splitQaapGitFileActionBatches({ root: batched.repo, files, renamedFrom, baseCommit: batchedBase });

            expect(batches.length).to.be.greaterThan(1);
            expect(await singleEndpoint.batchDiscard(single.repo, files, singleBase)).to.equal(200);
            for (const batch of batches) {
                expect(await batchedEndpoint.batchDiscard(batched.repo, batch, batchedBase)).to.equal(200);
            }
            expect(captureState(batched)).to.deep.equal(captureState(single));
        } finally {
            fs.rmSync(single.base, { recursive: true, force: true });
            fs.rmSync(batched.base, { recursive: true, force: true });
        }
    });

    it('without baseCommit (the composer), a side an earlier batch discarded is skipped, not refused', async () => {
        const setup = (context: RepoContext): void => {
            git(context.repo, ['mv', 'rename-old.ts', 'rename-new.ts']);
        };
        const single = createRepo(false);
        const batched = createRepo(false);
        try {
            setup(single);
            setup(batched);
            const endpoint = new DifferentialEndpoint();
            expect(await endpoint.batchDiscard(single.repo, ['rename-new.ts', 'rename-old.ts'], undefined)).to.equal(200);
            expect(await endpoint.batchDiscard(batched.repo, ['rename-new.ts'], undefined)).to.equal(200);
            expect(await endpoint.batchDiscard(batched.repo, ['rename-old.ts'], undefined)).to.equal(200);
            expect(captureState(batched)).to.deep.equal(captureState(single));
        } finally {
            fs.rmSync(single.base, { recursive: true, force: true });
            fs.rmSync(batched.base, { recursive: true, force: true });
        }
    });
});
