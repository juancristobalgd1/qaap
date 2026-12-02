// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveBaselineCommit, type QaapAgentConversation, type QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import { parseComposerGitActionDisplayMarker } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';

class GitActionStoreHarness extends QaapAgentConversationStore {
    seed(conversation: QaapAgentConversation): void {
        this.conversations.set(conversation.id, conversation);
    }

    override async persist(): Promise<void> { }

    override fire(_event: QaapAgentConversationEvent): void { }
}

describe('QaapAgentConversationStore git actions', () => {
    let store: GitActionStoreHarness;

    beforeEach(() => {
        store = new GitActionStoreHarness();
        store.seed({
            id: 'conversation-1',
            cwd: '/tmp/project',
            agentId: 'qaiq',
            title: 'UI task',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messages: [
                { id: 'user-1', role: 'user', content: 'Ship it', createdAt: 1 },
                { id: 'agent-1', role: 'agent', content: 'Done.', createdAt: 2 },
            ],
        });
    });

    it('replaces an optimistic pending git action row in place', () => {
        const pendingId = 'pending-git-action-123';
        store.seed({
            id: 'conversation-1',
            cwd: '/tmp/project',
            agentId: 'qaiq',
            title: 'UI task',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messages: [
                { id: 'user-1', role: 'user', content: 'Ship it', createdAt: 1 },
                {
                    id: pendingId,
                    role: 'user',
                    content: '<!-- qaap-composer-git-action %7B%22action%22%3A%22commit-push%22%2C%22label%22%3A%22Commit%20%26%20Push%22%2C%22status%22%3A%22running%22%7D -->',
                    createdAt: 2,
                },
            ],
        });
        const next = store.recordGitAction('conversation-1', {
            action: 'commit-push',
            label: 'Commit & Push',
            branch: 'main',
            status: 'completed',
        }, { replaceMessageId: pendingId });
        expect(next?.messages).to.have.length(2);
        expect(next?.messages[1]?.id).to.equal(pendingId);
        expect(parseComposerGitActionDisplayMarker(next?.messages[1]?.content ?? '')?.status).to.equal('completed');
    });

    it('appends the record under the pending id when the optimistic row was never posted to the server', () => {
        // The composer adds `pending-git-action-…` only to its local copy of the transcript, then asks the server
        // to replace it once the commit finished. That used to answer 404 "Conversation not found.".
        const pendingId = 'pending-git-action-1764600000000';
        const next = store.recordGitAction('conversation-1', {
            action: 'commit',
            label: 'Commit',
            branch: 'main',
            status: 'completed',
        }, { replaceMessageId: pendingId });
        expect(next, 'an existing conversation must not read as missing').to.not.equal(undefined);
        expect(next?.messages).to.have.length(3);
        expect(next?.messages[2]?.id).to.equal(pendingId);
        expect(parseComposerGitActionDisplayMarker(next?.messages[2]?.content ?? '')?.status).to.equal('completed');
    });

    it('does not store an unbounded or odd client id: a fresh server id is used instead', () => {
        for (const odd of ['x'.repeat(200), '<img src=x>', ' -leading-dash']) {
            const next = store.recordGitAction('conversation-1', {
                action: 'commit',
                label: 'Commit',
                status: 'failed',
            }, { replaceMessageId: odd.trim() });
            const appended = next?.messages[next.messages.length - 1];
            expect(appended?.id, odd.slice(0, 20)).to.not.equal(odd.trim());
            expect(appended?.id).to.match(/^[0-9a-f-]{36}$/);
        }
    });

    it('still answers undefined (404) only when the conversation itself is missing', () => {
        expect(store.recordGitAction('missing-conversation', {
            action: 'commit',
            label: 'Commit',
            status: 'completed',
        }, { replaceMessageId: 'pending-git-action-1' })).to.equal(undefined);
    });

    it('keeps the task baseline a completed commit answered, so the summary and the next commit use it', () => {
        const advanced = 'a'.repeat(40);
        const next = store.recordGitAction('conversation-1', {
            action: 'commit',
            label: 'Commit',
            status: 'completed',
        }, { replaceMessageId: 'pending-git-action-2', baselineCommit: advanced });
        expect(next?.taskBaselineCommit).to.equal(advanced);
        expect(resolveBaselineCommit(next!)).to.equal(advanced);
    });

    it('ignores a baseline on a failed record or one that is not a commit id', () => {
        const failed = store.recordGitAction('conversation-1', {
            action: 'commit',
            label: 'Commit',
            status: 'failed',
        }, { baselineCommit: 'b'.repeat(40) });
        expect(failed?.taskBaselineCommit).to.equal(undefined);
        const malformed = store.recordGitAction('conversation-1', {
            action: 'commit',
            label: 'Commit',
            status: 'completed',
        }, { baselineCommit: 'HEAD~1' });
        expect(malformed?.taskBaselineCommit).to.equal(undefined);
    });

    it('appends a display-only git action row without starting a turn', () => {
        const next = store.recordGitAction('conversation-1', {
            action: 'commit-push',
            label: 'Commit & Push',
            branch: 'main',
            status: 'completed',
            insertions: 4,
            deletions: 1,
        });
        expect(next?.status).to.equal('idle');
        expect(next?.messages).to.have.length(3);
        const gitRow = next?.messages[2];
        expect(gitRow?.role).to.equal('user');
        const parsed = parseComposerGitActionDisplayMarker(gitRow?.content ?? '');
        expect(parsed).to.deep.include({
            action: 'commit-push',
            label: 'Commit & Push',
            branch: 'main',
            status: 'completed',
            insertions: 4,
            deletions: 1,
        });
    });
});
