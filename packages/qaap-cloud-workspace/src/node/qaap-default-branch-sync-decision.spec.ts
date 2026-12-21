// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    decideDefaultBranchSyncState,
    findWorktreeForBranch,
    parseWorktreeListPorcelain,
    translateWorkerWorktreeEntries,
    type QaapDefaultBranchSyncDecisionInput,
} from './qaap-default-branch-sync-decision';

describe('decideDefaultBranchSyncState', () => {
    const base: QaapDefaultBranchSyncDecisionInput = {
        hasRemote: true, defaultBranch: 'master', localExists: true, behind: 0, ahead: 0, dirty: false, busy: false, fetchFailed: false,
    };
    const decide = (patch: Partial<QaapDefaultBranchSyncDecisionInput>): string => decideDefaultBranchSyncState({ ...base, ...patch });

    it('is behind when only the remote has commits', () => {
        expect(decide({ behind: 3 })).to.equal('behind');
    });
    it('is up to date at zero behind, even when ahead', () => {
        expect(decide({})).to.equal('up-to-date');
        expect(decide({ ahead: 2 })).to.equal('up-to-date');
    });
    it('is diverged when both sides have commits', () => {
        expect(decide({ behind: 1, ahead: 1 })).to.equal('diverged');
    });
    it('is dirty only when the branch is checked out and has tracked changes', () => {
        expect(decide({ behind: 1, checkedOutIn: '/r', dirty: true })).to.equal('dirty');
        expect(decide({ behind: 1, dirty: true })).to.equal('behind');
    });
    it('is busy only when the branch is checked out and an agent works there', () => {
        expect(decide({ behind: 1, checkedOutIn: '/r', busy: true })).to.equal('busy');
        expect(decide({ behind: 1, busy: true })).to.equal('behind');
    });
    it('stays behind when the branch is checked out in another worktree and clean', () => {
        expect(decide({ behind: 2, checkedOutIn: '/r.worktrees/x' })).to.equal('behind');
    });
    it('reports missing pieces', () => {
        expect(decide({ hasRemote: false })).to.equal('no-remote');
        expect(decide({ defaultBranch: undefined })).to.equal('no-default-branch');
        expect(decide({ localExists: false, behind: 1 })).to.equal('no-local-branch');
    });
    it('reports fetch-failed only without a remote-tracking ref; otherwise uses the cached ref', () => {
        expect(decide({ fetchFailed: true, remoteRefExists: false })).to.equal('fetch-failed');
        expect(decide({ fetchFailed: true, behind: 2 })).to.equal('behind');
        expect(decide({ fetchFailed: true })).to.equal('up-to-date');
    });
});

describe('parseWorktreeListPorcelain', () => {
    const lf = [
        'worktree /repo', 'HEAD abc', 'branch refs/heads/feature', '',
        'worktree /repo.worktrees/wt', 'HEAD def', 'branch refs/heads/master', '',
        'worktree /repo.worktrees/detached', 'HEAD 123', 'detached', '',
    ].join('\n');

    it('parses entries and finds the branch', () => {
        const entries = parseWorktreeListPorcelain(lf);
        expect(entries.map(e => e.path)).to.deep.equal(['/repo', '/repo.worktrees/wt', '/repo.worktrees/detached']);
        expect(entries[2].branchRef).to.equal(undefined);
        expect(findWorktreeForBranch(entries, 'refs/heads/master')?.path).to.equal('/repo.worktrees/wt');
        expect(findWorktreeForBranch(entries, 'refs/heads/nope')).to.equal(undefined);
    });
    it('handles CRLF output and a missing trailing blank line', () => {
        const entries = parseWorktreeListPorcelain(lf.replace(/\n/g, '\r\n').trimEnd());
        expect(entries).to.have.length(3);
        expect(entries[0]).to.deep.equal({ path: '/repo', branchRef: 'refs/heads/feature' });
    });
    it('marks bare repositories', () => {
        expect(parseWorktreeListPorcelain('worktree /bare.git\nbare\n')).to.deep.equal([{ path: '/bare.git', bare: true }]);
    });
});

describe('translateWorkerWorktreeEntries', () => {
    const pairs = [
        { root: '/srv/repos/users/ana', mount: '/workspace' },
        { root: '/srv/worktrees/ana', mount: '/workspace/.qaap-worktrees' },
    ];
    it('maps worker paths back to backend paths, longest mount first', () => {
        const entries = translateWorkerWorktreeEntries([
            { path: '/workspace/acme/app', branchRef: 'refs/heads/master' },
            { path: '/workspace/.qaap-worktrees/t1', branchRef: 'refs/heads/task' },
            { path: '/workspace', bare: true },
        ], pairs);
        expect(entries.map(e => e.path)).to.deep.equal(['/srv/repos/users/ana/acme/app', '/srv/worktrees/ana/t1', '/srv/repos/users/ana']);
        expect(entries.some(e => e.foreign)).to.equal(false);
    });
    it('marks paths outside every mount as foreign and leaves them unmapped', () => {
        const [entry] = translateWorkerWorktreeEntries([{ path: '/workspace-evil/x' }], pairs);
        expect(entry).to.deep.equal({ path: '/workspace-evil/x', foreign: true });
    });
    it('is the identity without mounts (git ran on the host)', () => {
        const input = [{ path: '/repo' }];
        expect(translateWorkerWorktreeEntries(input, undefined)).to.deep.equal(input);
    });
});
