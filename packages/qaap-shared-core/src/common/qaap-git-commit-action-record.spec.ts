// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { parseComposerGitActionDisplayMarker } from './qaap-composer-git-action-display';
import {
    buildGitCommitActionDisplayMetadata,
    buildRecordableGitCommitAction,
    resolveGitCommitWorkflowLabel,
} from './qaap-git-commit-action-record';

describe('git commit action record', () => {

    const stat = { files: 2, insertions: 5, deletions: 1 };

    describe('resolveGitCommitWorkflowLabel', () => {
        it('labels each workflow action', () => {
            expect(resolveGitCommitWorkflowLabel('commit')).to.equal('Commit');
            expect(resolveGitCommitWorkflowLabel('commit-push')).to.equal('Commit & Push');
            expect(resolveGitCommitWorkflowLabel('commit-create-pr')).to.equal('Commit & Create PR');
            expect(resolveGitCommitWorkflowLabel('create-branch-commit')).to.equal('Create Branch & Commit');
        });
    });

    describe('buildGitCommitActionDisplayMetadata', () => {
        it('carries the hash, message, branch and stat of a completed commit', () => {
            expect(buildGitCommitActionDisplayMetadata('commit-push', 'completed', {
                branch: 'main', commitHash: 'abc123', commitMessage: 'fix: x', stat,
            })).to.deep.equal({
                action: 'commit-push',
                label: 'Commit & Push',
                status: 'completed',
                branch: 'main',
                commitHash: 'abc123',
                commitMessage: 'fix: x',
                files: 2,
                insertions: 5,
                deletions: 1,
            });
        });

        it('keeps a bounded reason only on failed cards, even when reusing the same facts', () => {
            const facts = { error: '  ' + 'x'.repeat(410) + '  ' };
            const failed = buildGitCommitActionDisplayMetadata('commit-push', 'failed', facts);
            expect(failed.error).to.equal('x'.repeat(400));
            expect(buildGitCommitActionDisplayMetadata('commit-push', 'failed', { error: '  ' })).not.to.have.property('error');
            for (const status of ['running', 'completed'] as const) {
                expect(buildGitCommitActionDisplayMetadata('commit-push', status, facts)).not.to.have.property('error');
            }
        });

        it('omits the optional fields that are absent', () => {
            expect(buildGitCommitActionDisplayMetadata('commit', 'running')).to.deep.equal({
                action: 'commit', label: 'Commit', status: 'running',
            });
        });
    });

    describe('buildRecordableGitCommitAction', () => {
        it('records a commit that has a hash and a conversation, with its baseline', () => {
            const recordable = buildRecordableGitCommitAction({
                action: 'commit',
                conversationId: 'conv-1',
                result: { commitHash: 'abc123', commitMessage: 'fix: x', stat, baselineCommit: 'base1' },
            });
            expect(recordable?.conversationId).to.equal('conv-1');
            expect(recordable?.baselineCommit).to.equal('base1');
            expect(recordable?.metadata.status).to.equal('completed');
            expect(recordable?.metadata.commitHash).to.equal('abc123');
        });

        it('produces a marker the transcript parses back into the same Commit card', () => {
            const recordable = buildRecordableGitCommitAction({
                action: 'commit', conversationId: 'conv-1', result: { commitHash: 'abc123', branch: 'main' },
            });
            expect(recordable).to.not.equal(undefined);
            const parsed = parseComposerGitActionDisplayMarker(
                // The marker the composer writes for the same metadata.
                `<!-- qaap-composer-git-action ${encodeURIComponent(JSON.stringify(recordable!.metadata)).replace(/-/g, '%2D')} -->`,
            );
            expect(parsed?.commitHash).to.equal('abc123');
            expect(parsed?.label).to.equal('Commit');
        });

        it('does not record without a commit hash (e.g. the plain GIT_COMMIT path)', () => {
            expect(buildRecordableGitCommitAction({ action: 'commit', conversationId: 'conv-1', result: {} })).to.equal(undefined);
        });

        it('does not record when the review is not tied to a conversation', () => {
            expect(buildRecordableGitCommitAction({
                action: 'commit', conversationId: undefined, result: { commitHash: 'abc123' },
            })).to.equal(undefined);
        });

        it('leaves baselineCommit out when the server reported none', () => {
            const recordable = buildRecordableGitCommitAction({
                action: 'commit', conversationId: 'conv-1', result: { commitHash: 'abc123' },
            });
            expect(recordable).to.not.equal(undefined);
            expect('baselineCommit' in recordable!).to.equal(false);
        });
    });
});
