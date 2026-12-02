// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapGitBufferRunResult, QaapGitRunResult } from './qaap-agent-conversation-store-git';
import { QaapGitTreeMerger, type QaapGitTreeMergeBufferRunner, type QaapGitTreeMergeResult, type QaapGitTreeMergeRunner } from './qaap-git-tree-merger';

const ID = ['-c', 'user.email=t@qaap.local', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null'];

const realGit: QaapGitTreeMergeRunner = (cwd, args, env, _timeoutMs, input) => {
    const result = spawnSync('git', [...ID, ...args], { cwd, env: { ...process.env, ...env }, input, encoding: 'utf8' });
    return Promise.resolve<QaapGitRunResult>({ status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' });
};

/** The same git, stdout as bytes (what `mutatingGitBuffer` returns). */
const realGitBuffer: QaapGitTreeMergeBufferRunner = (cwd, args, env) => {
    const result = spawnSync('git', [...ID, ...args], { cwd, env: { ...process.env, ...env } });
    return Promise.resolve<QaapGitBufferRunResult>({ status: result.status, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr?.toString('utf8') ?? '' });
};

/** A git that predates `merge-tree --merge-base` (< 2.40), whatever git runs the spec. */
class OldGitTreeMerger extends QaapGitTreeMerger {
    protected override async supportsMergeBase(): Promise<boolean> {
        return false;
    }
}

describe('QaapGitTreeMerger', function (): void {
    this.timeout(30_000);

    let repo: string;
    const git = (...args: string[]): string => {
        const result = spawnSync('git', [...ID, ...args], { cwd: repo, encoding: 'utf8' });
        if (result.status !== 0) {
            throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
        }
        return result.stdout.trim();
    };
    /** Exec bits to record in the next commit, by file. `chmod` is not enough: on Windows core.fileMode is false and the bit never reaches the index. */
    let execBits = new Map<string, boolean>();
    const write = (file: string, content: string | Buffer, mode?: number): void => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), content);
        if (mode !== undefined) {
            fs.chmodSync(path.join(repo, file), mode);
            execBits.set(file, (mode & 0o111) !== 0);
        }
    };
    const commit = (message: string): string => {
        git('add', '-A');
        // `update-index --chmod` sets the mode in the index whatever core.fileMode says.
        for (const [file, executable] of execBits) {
            git('update-index', executable ? '--chmod=+x' : '--chmod=-x', '--', file);
        }
        execBits = new Map<string, boolean>();
        git('commit', '-qm', message, '--allow-empty');
        return git('rev-parse', 'HEAD');
    };
    /** `fork` is the common ancestor; `ours` and `theirs` are branches made by `onOurs` / `onTheirs`. */
    const scenario = (setup: () => void, onOurs: () => void, onTheirs: () => void): { base: string; ours: string; theirs: string } => {
        setup();
        const base = commit('base');
        onOurs();
        const ours = commit('ours');
        git('checkout', '-q', '--detach', base);
        onTheirs();
        const theirs = commit('theirs');
        return { base, ours, theirs };
    };
    const gitSupportsMergeBase = (): boolean => {
        const usage = spawnSync('git', ['merge-tree', '-h'], { encoding: 'utf8' });
        return /merge-base/.test(`${usage.stdout}\n${usage.stderr}`);
    };
    const lines = (...numbers: number[]): string => numbers.map(n => `line ${n}\n`).join('');

    beforeEach(() => {
        execBits = new Map<string, boolean>();
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-tree-merger-'));
        git('init', '-q');
        git('checkout', '-q', '-b', 'main');
    });

    afterEach(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    /** The fallback result, and (when this git has `--merge-base`) the native one, which must agree. */
    async function bothWays(shape: { base: string; ours: string; theirs: string }): Promise<QaapGitTreeMergeResult> {
        const fallback = await new OldGitTreeMerger(realGit, realGitBuffer).merge(repo, shape.base, shape.ours, shape.theirs);
        if (gitSupportsMergeBase()) {
            const native = await new QaapGitTreeMerger(realGit, realGitBuffer).merge(repo, shape.base, shape.ours, shape.theirs);
            expect(fallback.kind, 'fallback and merge-tree agree on conflict or not').to.equal(native.kind);
            if (native.kind === 'merged' && fallback.kind === 'merged') {
                expect(fallback.tree, 'same merged tree').to.equal(native.tree);
            }
            if (native.kind === 'conflict' && fallback.kind === 'conflict') {
                expect([...fallback.conflicts].sort(), 'same conflicting paths').to.deep.equal([...native.conflicts].sort());
            }
        }
        return fallback;
    }

    it('merges changes to different files', async () => {
        const result = await bothWays(scenario(
            () => { write('a.ts', 'a\n'); write('b.ts', 'b\n'); },
            () => write('a.ts', 'a ours\n'),
            () => { write('b.ts', 'b theirs\n'); write('c.ts', 'new\n'); },
        ));
        expect(result.kind).to.equal('merged');
        const tree = (result as { tree: string }).tree;
        expect(git('show', `${tree}:a.ts`)).to.equal('a ours');
        expect(git('show', `${tree}:b.ts`)).to.equal('b theirs');
        expect(git('show', `${tree}:c.ts`)).to.equal('new');
    });

    it('merges edits of the same file that do not overlap', async () => {
        const result = await bothWays(scenario(
            () => write('f.txt', lines(1, 2, 3, 4, 5, 6, 7, 8, 9, 10)),
            () => write('f.txt', `ours\n${lines(2, 3, 4, 5, 6, 7, 8, 9, 10)}`),
            () => write('f.txt', `${lines(1, 2, 3, 4, 5, 6, 7, 8, 9)}theirs\n`),
        ));
        expect(result.kind).to.equal('merged');
        expect(git('show', `${(result as { tree: string }).tree}:f.txt`)).to.equal(`ours\n${lines(2, 3, 4, 5, 6, 7, 8, 9)}theirs`);
    });

    it('merges a Latin-1 (not UTF-8) text file edited at both ends, to the tree merge-tree writes', async () => {
        const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
        const body = ['primera línea', 'café', 'señal', 'niño', 'año', 'canción', 'corazón', 'último', 'adiós', 'fin'];
        const result = await bothWays(scenario(
            () => write('latin1.txt', latin1(`${body.join('\n')}\n`)),
            () => write('latin1.txt', latin1(`PRIMERA línea de él\n${body.slice(1).join('\n')}\n`)),
            () => write('latin1.txt', latin1(`${body.slice(0, -1).join('\n')}\nfin, así acaba\n`)),
        ));
        expect(result.kind).to.equal('merged');
        const tree = (result as { tree: string }).tree;
        const merged = spawnSync('git', ['cat-file', 'blob', `${tree}:latin1.txt`], { cwd: repo });
        expect(merged.stdout.toString('latin1')).to.equal(`PRIMERA línea de él\n${body.slice(1, -1).join('\n')}\nfin, así acaba\n`);
    });

    it('reports a conflict when both sides change the same lines, naming the file', async () => {
        const result = await bothWays(scenario(
            () => { write('f.txt', lines(1, 2, 3)); write('other.txt', 'x\n'); },
            () => write('f.txt', 'ours\nline 2\nline 3\n'),
            () => { write('f.txt', 'theirs\nline 2\nline 3\n'); write('other.txt', 'y\n'); },
        ));
        expect(result).to.deep.equal({ kind: 'conflict', conflicts: ['f.txt'] });
    });

    it('reports a conflict when one side edits a file the other deleted', async () => {
        const result = await bothWays(scenario(
            () => { write('f.txt', 'one\n'); write('keep.txt', 'k\n'); },
            () => write('f.txt', 'one ours\n'),
            () => fs.rmSync(path.join(repo, 'f.txt')),
        ));
        expect(result).to.deep.equal({ kind: 'conflict', conflicts: ['f.txt'] });
    });

    it('reports a conflict when both sides add the same path with different content', async () => {
        const result = await bothWays(scenario(
            () => write('keep.txt', 'k\n'),
            () => write('new.txt', 'ours\n'),
            () => write('new.txt', 'theirs\n'),
        ));
        expect(result.kind).to.equal('conflict');
    });

    it('takes a deletion the other side did not touch, and an addition on one side only', async () => {
        const result = await bothWays(scenario(
            () => { write('gone.txt', 'bye\n'); write('keep.txt', 'k\n'); },
            () => write('added.txt', 'new\n'),
            () => fs.rmSync(path.join(repo, 'gone.txt')),
        ));
        expect(result.kind).to.equal('merged');
        const tree = (result as { tree: string }).tree;
        expect(git('ls-tree', '--name-only', tree).split('\n').sort()).to.deep.equal(['added.txt', 'keep.txt']);
    });

    it('accepts the same change made on both sides, and keeps a mode change from one side', async () => {
        const result = await bothWays(scenario(
            () => { write('same.txt', 'old\n'); write('run.sh', 'echo\n', 0o644); },
            () => { write('same.txt', 'new\n'); write('run.sh', 'echo\n', 0o755); },
            () => { write('same.txt', 'new\n'); write('run.sh', 'echo hi\n', 0o644); },
        ));
        expect(result.kind).to.equal('merged');
        const tree = (result as { tree: string }).tree;
        expect(git('show', `${tree}:same.txt`)).to.equal('new');
        expect(git('ls-tree', tree, 'run.sh')).to.match(/^100755 blob [0-9a-f]+\trun\.sh$/);
        expect(git('show', `${tree}:run.sh`)).to.equal('echo hi');
    });

    it('never touches the work tree or the real index', async () => {
        const shape = scenario(
            () => write('f.txt', lines(1, 2, 3, 4, 5, 6, 7, 8, 9, 10)),
            () => write('f.txt', `ours\n${lines(2, 3, 4, 5, 6, 7, 8, 9, 10)}`),
            () => write('f.txt', `${lines(1, 2, 3, 4, 5, 6, 7, 8, 9)}theirs\n`),
        );
        write('dirty.txt', 'uncommitted\n');
        git('add', 'dirty.txt');
        const before = { status: git('status', '--porcelain'), index: git('ls-files', '--stage'), head: git('rev-parse', 'HEAD') };
        await new OldGitTreeMerger(realGit, realGitBuffer).merge(repo, shape.base, shape.ours, shape.theirs);
        expect({ status: git('status', '--porcelain'), index: git('ls-files', '--stage'), head: git('rev-parse', 'HEAD') }).to.deep.equal(before);
        expect(fs.readdirSync(path.join(repo, '.git')).filter(name => name.startsWith('qaap-merge-'))).to.deep.equal([]);
    });

    describe('git version detection', () => {
        const shape = (): { base: string; ours: string; theirs: string } => scenario(
            () => write('a.txt', 'a\n'),
            () => write('b.txt', 'ours\n'),
            () => write('c.txt', 'theirs\n'),
        );

        /** Runs real git, except that `merge-tree` behaves like git 2.39. */
        const oldGitRunner = (calls: string[][]): QaapGitTreeMergeRunner => (cwd, args, env, timeout, input) => {
            if (args[0] === 'merge-tree') {
                calls.push(args);
                return Promise.resolve({
                    status: 129,
                    stdout: '',
                    stderr: args[1] === '-h' ? 'usage: git merge-tree [--write-tree] [<options>] <branch1> <branch2>\n' : 'error: unknown option `merge-base=abc\'\n',
                });
            }
            return realGit(cwd, args, env, timeout, input);
        };

        it('probes once on a git without --merge-base and merges through the index from then on', async () => {
            const { base, ours, theirs } = shape();
            const calls: string[][] = [];
            const merger = new QaapGitTreeMerger(oldGitRunner(calls), realGitBuffer);
            const first = await merger.merge(repo, base, ours, theirs);
            const second = await merger.merge(repo, base, ours, theirs);
            expect(first.kind).to.equal('merged');
            expect(second).to.deep.equal(first);
            expect(calls).to.deep.equal([['merge-tree', '-h']]);
            const tree = (first as { tree: string }).tree;
            expect(git('ls-tree', '--name-only', tree).split('\n').sort()).to.deep.equal(['a.txt', 'b.txt', 'c.txt']);
        });

        it('falls back (and stops trying) when a git that claims --merge-base rejects it', async () => {
            const { base, ours, theirs } = shape();
            const calls: string[][] = [];
            const runner: QaapGitTreeMergeRunner = (cwd, args, env, timeout, input) => {
                if (args[0] === 'merge-tree' && args[1] === '-h') {
                    calls.push(args);
                    return Promise.resolve({ status: 129, stdout: 'usage: git merge-tree [--write-tree]\n    --[no-]merge-base <commit>\n', stderr: '' });
                }
                return oldGitRunner(calls)(cwd, args, env, timeout, input);
            };
            const merger = new QaapGitTreeMerger(runner, realGitBuffer);
            expect((await merger.merge(repo, base, ours, theirs)).kind).to.equal('merged');
            const callsAfterFirst = calls.length;
            expect((await merger.merge(repo, base, ours, theirs)).kind).to.equal('merged');
            expect(calls.length, 'no merge-tree call once the support was found missing').to.equal(callsAfterFirst);
        });

        it('uses merge-tree when this git supports --merge-base', async function (): Promise<void> {
            if (!gitSupportsMergeBase()) {
                this.skip();
            }
            const { base, ours, theirs } = shape();
            const seen: string[][] = [];
            const merger = new QaapGitTreeMerger((cwd, args, env, timeout, input) => {
                seen.push(args);
                return realGit(cwd, args, env, timeout, input);
            }, realGitBuffer);
            expect((await merger.merge(repo, base, ours, theirs)).kind).to.equal('merged');
            expect(seen.some(args => args[0] === 'merge-tree' && args.includes('--write-tree'))).to.equal(true);
            expect(seen.some(args => args[0] === 'read-tree')).to.equal(false);
        });

        it('does not cache a probe of a git that never ran', async () => {
            const { base, ours, theirs } = shape();
            let failing = true;
            const merger = new QaapGitTreeMerger((cwd, args, env, timeout, input) => failing && args[0] === 'merge-tree'
                ? Promise.resolve({ status: null, stdout: '', stderr: 'spawn failed' })
                : realGit(cwd, args, env, timeout, input), realGitBuffer);
            expect((await merger.merge(repo, base, ours, theirs)).kind).to.equal('merged');
            failing = false;
            expect((await merger.merge(repo, base, ours, theirs)).kind).to.equal('merged');
        });
    });
});
