// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveTranscriptApprovalQueryCwd, resolveTranscriptInlineApproval } from './qaap-transcript-approval-inline';

describe('resolveTranscriptInlineApproval', () => {
    it('returns the newest pending approval for the open conversation', () => {
        const pending = resolveTranscriptInlineApproval([
            {
                id: 'a1',
                conversationId: 'conv-1',
                cwd: '/repo',
                agentId: 'qaiq',
                conversationTitle: 'Fix auth',
                kind: 'tool',
                toolName: 'Bash',
                summary: 'Run npm test',
                createdAt: 10,
            },
            {
                id: 'a2',
                conversationId: 'conv-1',
                cwd: '/repo',
                agentId: 'qaiq',
                conversationTitle: 'Fix auth',
                kind: 'tool',
                toolName: 'Edit',
                summary: 'Edit src/foo.ts',
                createdAt: 20,
            },
        ], 'conv-1');
        expect(pending?.id).to.equal('a2');
    });
});

describe('resolveTranscriptApprovalQueryCwd', () => {
    const worktree = '/tmp/qaap-worktrees/alice/task-1';
    const projectRoot = '/workspace/repos/users/alice/alice/DOMINIQ';

    it('asks for the worktree cwd of the open conversation, not the project root', () => {
        expect(resolveTranscriptApprovalQueryCwd(worktree, worktree, projectRoot)).to.equal(worktree);
    });

    it('falls back to the summary cwd, then to the project root, when the conversation has none', () => {
        expect(resolveTranscriptApprovalQueryCwd(undefined, worktree, projectRoot)).to.equal(worktree);
        expect(resolveTranscriptApprovalQueryCwd('  ', undefined, projectRoot)).to.equal(projectRoot);
        expect(resolveTranscriptApprovalQueryCwd(undefined, undefined, undefined)).to.equal(undefined);
    });
});
