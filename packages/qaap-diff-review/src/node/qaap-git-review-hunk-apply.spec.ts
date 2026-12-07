// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapGitReviewEndpoint, isQaapTaskWorktreePath } from './qaap-git-review-endpoint';

class TestGitReviewEndpoint extends QaapGitReviewEndpoint {
    applyHunk(root: string, file: string, index: number, mode: 'stage' | 'discard', changes?: string[], lines?: string[]): Promise<boolean> {
        return this.applyFileHunk(root, file, index, mode, changes, lines);
    }
}

describe('QaapGitReviewEndpoint.applyFileHunk (integration, real git)', () => {
    let repo: string;
    const endpoint = new TestGitReviewEndpoint();
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

    // A 12-line file; edits produce two separate, non-adjacent hunks.
    const base = Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join('\n') + '\n';
    const edited = base.replace('line2\n', 'line2\nADDED-TOP\n').replace('line11\n', 'line11\nADDED-BOTTOM\n');

    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-hunk-'));
        git('init', '-b', 'main');
        git('config', 'user.email', 't@e.com');
        git('config', 'user.name', 'T');
        fs.writeFileSync(path.join(repo, 'f.txt'), base);
        git('add', '-A');
        git('commit', '-m', 'base');
        fs.writeFileSync(path.join(repo, 'f.txt'), edited);
    });

    afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

    it('stages only the selected hunk, leaving the other unstaged', async () => {
        const ok = await endpoint.applyHunk(repo, 'f.txt', 0, 'stage');
        expect(ok).to.equal(true);
        // The staged diff contains only the top change; the bottom change is still unstaged.
        expect(git('diff', '--cached')).to.contain('ADDED-TOP').and.not.contain('ADDED-BOTTOM');
        expect(git('diff')).to.contain('ADDED-BOTTOM').and.not.contain('ADDED-TOP');
        // The working file is untouched — both edits still present on disk.
        const onDisk = fs.readFileSync(path.join(repo, 'f.txt'), 'utf8');
        expect(onDisk).to.contain('ADDED-TOP');
        expect(onDisk).to.contain('ADDED-BOTTOM');
    });

    it('discards only the selected hunk from the working tree, keeping the other', async () => {
        const ok = await endpoint.applyHunk(repo, 'f.txt', 0, 'discard');
        expect(ok).to.equal(true);
        const onDisk = fs.readFileSync(path.join(repo, 'f.txt'), 'utf8');
        expect(onDisk).to.not.contain('ADDED-TOP');    // discarded
        expect(onDisk).to.contain('ADDED-BOTTOM');     // kept
    });

    it('returns false for an out-of-range hunk index (no tree mutation)', async () => {
        const ok = await endpoint.applyHunk(repo, 'f.txt', 9, 'stage');
        expect(ok).to.equal(false);
        expect(git('diff', '--cached')).to.equal('');
    });

    it('discards a hunk located by its changed lines even when another hunk is staged (indexes shifted)', async () => {
        // Stage the top change: the unstaged diff now has only the bottom hunk (index 0), while the HEAD-vs-tree
        // diff the chat showed still lists it as index 1.
        await endpoint.applyHunk(repo, 'f.txt', 0, 'stage');
        const ok = await endpoint.applyHunk(repo, 'f.txt', 1, 'discard', ['+ADDED-BOTTOM']);
        expect(ok).to.equal(true);
        const onDisk = fs.readFileSync(path.join(repo, 'f.txt'), 'utf8');
        expect(onDisk).to.contain('ADDED-TOP');
        expect(onDisk).to.not.contain('ADDED-BOTTOM');
    });

    it('with two hunks adding the same line, rejects the one whose context matches (never the other)', async () => {
        fs.writeFileSync(path.join(repo, 'f.txt'), base.replace('line2\n', 'line2\nSAME\n').replace('line11\n', 'line11\nSAME\n'));
        // Changes alone are ambiguous: refused, nothing touched.
        expect(await endpoint.applyHunk(repo, 'f.txt', 0, 'discard', ['+SAME'])).to.equal(false);
        // With the bottom hunk's context it reverts exactly that one.
        const bottom = [' line9', ' line10', ' line11', '+SAME', ' line12'];
        expect(await endpoint.applyHunk(repo, 'f.txt', 0, 'discard', ['+SAME'], bottom)).to.equal(true);
        const onDisk = fs.readFileSync(path.join(repo, 'f.txt'), 'utf8');
        expect(onDisk).to.contain('line2\nSAME\n');
        expect(onDisk).to.not.contain('line11\nSAME\n');
    });

    it('treats +++ / --- lines inside a hunk as content', async () => {
        fs.writeFileSync(path.join(repo, 'f.txt'), base.replace('line6\n', 'line6\n++i;\n'));
        expect(await endpoint.applyHunk(repo, 'f.txt', 0, 'discard', ['+++i;'])).to.equal(true);
        expect(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8')).to.equal(base);
    });

    it('rejecting the whole-file hunk of a new untracked file removes the file (only on an exact match)', async () => {
        fs.writeFileSync(path.join(repo, 'f.txt'), base);
        fs.writeFileSync(path.join(repo, 'new.txt'), 'hello\nworld\n');
        expect(await endpoint.applyHunk(repo, 'new.txt', 0, 'discard', ['+hello'])).to.equal(false);
        expect(fs.existsSync(path.join(repo, 'new.txt'))).to.equal(true);
        expect(await endpoint.applyHunk(repo, 'new.txt', 0, 'discard', ['+hello', '+world'])).to.equal(true);
        expect(fs.existsSync(path.join(repo, 'new.txt'))).to.equal(false);
    });

    it('refuses a hunk whose changed lines are no longer in the file', async () => {
        const ok = await endpoint.applyHunk(repo, 'f.txt', 0, 'discard', ['+NOT-THERE']);
        expect(ok).to.equal(false);
        expect(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8')).to.equal(edited);
    });
});

describe('QaapGitReviewEndpoint repository root of a removed task worktree', () => {
    class RootProbe extends QaapGitReviewEndpoint {
        probe(raw: string): { status?: number; body?: { error?: string } } {
            const out: { status?: number; body?: { error?: string } } = {};
            const res = {
                status(code: number) { out.status = code; return this; },
                json(body: { error?: string }) { out.body = body; return this; },
            };
            void this.resolveRepositoryRoot(raw, {} as never, res as never);
            return out;
        }
    }
    const endpoint = new RootProbe();

    it('answers 410 with a clear message for a missing qaap-worktrees path', () => {
        const result = endpoint.probe(path.join(os.tmpdir(), 'qaap-worktrees', '_dev', 'gone-0000'));
        expect(result.status).to.equal(410);
        expect(result.body?.error).to.contain('no longer exists');
    });

    it('keeps the generic 400 for any other missing path (no existence oracle outside qaap-worktrees)', () => {
        const result = endpoint.probe(path.join(os.tmpdir(), 'somewhere-else', 'missing-0000'));
        expect(result.status).to.equal(400);
    });

    it('recognises task worktree paths on POSIX and Windows', () => {
        expect(isQaapTaskWorktreePath('/tmp/qaap-worktrees/alice/abc')).to.equal(true);
        expect(isQaapTaskWorktreePath('C:\\Users\\a\\.qaap\\qaap-worktrees\\a\\b')).to.equal(true);
        expect(isQaapTaskWorktreePath('/workspace/repos/users/alice/repo')).to.equal(false);
    });
});
