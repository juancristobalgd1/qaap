// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapExternalTaskOrigin, QaapExternalTaskStatus } from '../common/qaap-external-task';
import { buildExternalTaskStatusComment } from '../common/qaap-external-task';
import { QaapExternalTaskNotifier } from './qaap-external-task-notifier';

const origin: QaapExternalTaskOrigin = {
    source: 'github', owner: 'acme', repo: 'demo', repositoryId: 1, issueNumber: 7, issueUrl: 'https://github.com/acme/demo/issues/7',
    requester: 'alice', issueAuthor: 'alice', deliveryId: 'd1', requestedAt: 0,
};

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('QaapExternalTaskNotifier', () => {
    let conv: any;
    let posted: QaapExternalTaskStatus[];
    let notifier: QaapExternalTaskNotifier;
    const notified = new Set<string>();

    function settle(): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, 10));
    }

    beforeEach(() => {
        notified.clear();
        posted = [];
        conv = {
            id: 'c1', status: 'idle', externalTask: origin,
            messages: [{ id: 'u1', role: 'user', content: 'x' }, { id: 'a1', role: 'agent', content: 'AGENT-WORDS' }],
        };
        notifier = new QaapExternalTaskNotifier();
        Object.assign(notifier, {
            store: { get: () => conv },
            tasks: { markNotified: (_id: string, key: string) => !notified.has(key) && !!notified.add(key) },
            launcher: { postStatus: async (_origin: QaapExternalTaskOrigin, status: QaapExternalTaskStatus) => { posted.push(status); return true; } },
            push: undefined,
        });
    });

    const update = (): void => (notifier as any).onConversationEvent({ type: 'updated', conversation: conv });
    const pullRequestOutcome = (): void => (notifier as any).onPullRequestOutcome({ conversationId: 'c1', outcome: 'no-changes', lastUserMessageId: 'u1' });

    it('tells the issue once that a blocked turn needs the requester, never with the agent\'s words', async () => {
        conv.messages[0].turnVerdict = { taskState: 'blocked', blockedNeed: 'AGENT-WORDS' };
        update();
        update();
        pullRequestOutcome();
        await settle();
        expect(posted).to.deep.equal([{ kind: 'blocked' }]);
        const comment = buildExternalTaskStatusComment(posted[0], origin);
        expect(comment).to.contain('@alice').and.not.contain('AGENT-WORDS');
    });

    it('tells a pull request error as "could not finish", never as "no changes"', async () => {
        conv.taskPullRequest = { owner: 'acme', repo: 'demo', branch: 'b', state: 'open', updatedAt: 0, lastError: 'push failed' };
        update();
        pullRequestOutcome();
        await settle();
        expect(posted).to.deep.equal([{ kind: 'failed' }]);
    });

    it('still tells a finished turn without changes as "no changes"', async () => {
        conv.messages[0].turnVerdict = { taskState: 'completed' };
        update();
        pullRequestOutcome();
        await settle();
        expect(posted).to.deep.equal([{ kind: 'no-changes' }]);
    });
});
