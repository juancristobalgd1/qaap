// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapPullRequestWatch } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import type { QaapAgentConversation, QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { updateExtracted } from './qaap-agent-conversation-store-streaming2';
import { recordTaskPullRequestExtracted } from './qaap-agent-conversation-store-task-pr';

function fakeContext(conv: QaapAgentConversation): { ctx: QaapAgentConversationStoreContext; fired: QaapAgentConversationEvent[] } {
    const fired: QaapAgentConversationEvent[] = [];
    const conversations = new Map([[conv.id, conv]]);
    const ctx = {
        conversations,
        fire: (event: QaapAgentConversationEvent) => fired.push(event),
        persist: async () => undefined,
        publishFinalizedAgentMessage: () => undefined,
    } as unknown as QaapAgentConversationStoreContext;
    return { ctx, fired };
}

const CONV: QaapAgentConversation = {
    id: 'c1', cwd: '/repo', agentId: 'qaiq', title: 'T', status: 'idle', createdAt: 0, updatedAt: 0,
    messages: [{ id: 'u1', role: 'user', content: 'x', createdAt: 1 }, { id: 'a1', role: 'agent', content: 'done', createdAt: 2 }],
};

describe('task pull request conversation state', () => {

    it('PATCH taskPullRequestEnabled stores the opt-out and clears it again', () => {
        const { ctx, fired } = fakeContext(CONV);
        const off = updateExtracted(ctx, 'c1', { taskPullRequestEnabled: false });
        expect(off?.taskPullRequestEnabled).to.equal(false);
        expect(fired.at(-1)).to.deep.include({ type: 'updated' });
        expect((fired.at(-1) as { conversation: { taskPullRequestEnabled?: boolean } }).conversation.taskPullRequestEnabled).to.equal(false);
        const on = updateExtracted(ctx, 'c1', { taskPullRequestEnabled: true });
        expect(on?.taskPullRequestEnabled).to.equal(undefined);
    });

    it('watches a newly published PR, but never restarts it after Stop', () => {
        const { ctx } = fakeContext(CONV);
        const link = { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', number: 42, state: 'open' as const };
        const pr = { ...link, updatedAt: 1 };
        const published = recordTaskPullRequestExtracted(ctx, 'c1', pr, { linkedPullRequest: link })!;
        expect(published.pullRequestWatch).to.include({ mode: 'notify', number: 42, state: 'watching' });
        const stopped = { ...published.pullRequestWatch!, state: 'stopped' as const, stopReason: 'user' as const };
        ctx.conversations.set('c1', { ...published, pullRequestWatch: stopped });
        expect(recordTaskPullRequestExtracted(ctx, 'c1', pr, { linkedPullRequest: link })?.pullRequestWatch).to.equal(stopped);
    });

    /** A pull request watch on `number` in the given state (what the watch service keeps in its one slot). */
    function watchOn(number: number, state: 'watching' | 'stopped', mode: 'notify' | 'autofix'): QaapPullRequestWatch {
        return {
            owner: 'acme', repo: 'demo', number, url: `https://github.com/acme/demo/pull/${number}`, startedAt: 1, startedBy: 'task-pr',
            state, mode, lastSeen: { reviewIds: [], commentIds: [] },
            ...(state === 'stopped' ? { stopReason: 'merged' as const } : {}),
        };
    }

    /** The task's pull request #7 was merged; the task opened #8 for its next change. */
    const FINISHED_PREDECESSOR = { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', number: 7, state: 'merged' as const, updatedAt: 1 };
    const SUCCESSOR = { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1-2', number: 8, state: 'open' as const, updatedAt: 2 };
    const SUCCESSOR_LINK = { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1-2', number: 8, state: 'open' as const };

    it('hands the link and the watch over to the next task PR when the finished one was merged', () => {
        const finishedConv: QaapAgentConversation = {
            ...CONV,
            taskPullRequest: FINISHED_PREDECESSOR,
            linkedPullRequest: { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', number: 7, state: 'open' },
            pullRequestWatch: watchOn(7, 'stopped', 'notify'),
        };
        const { ctx } = fakeContext(finishedConv);
        const next = recordTaskPullRequestExtracted(ctx, 'c1', SUCCESSOR, { linkedPullRequest: SUCCESSOR_LINK })!;
        expect(next.linkedPullRequest).to.include({ number: 8, branch: 'qaap/task/c1-2' });
        expect(next.pullRequestWatch).to.include({ number: 8, state: 'watching', mode: 'notify' });
    });

    it('hands the link over even after an intermediate record of the new branch replaced the finished one', () => {
        const intermediate = { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1-2', state: 'open' as const, updatedAt: 2 };
        const finishedConv: QaapAgentConversation = {
            ...CONV,
            taskPullRequest: intermediate,
            linkedPullRequest: { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', number: 7, state: 'open' },
            pullRequestWatch: watchOn(7, 'stopped', 'notify'),
        };
        const { ctx } = fakeContext(finishedConv);
        const successor = {
            ...SUCCESSOR,
            divergence: { at: 2, remoteSha: 'abc', resolution: 'new-branch' as const, previousBranch: 'qaap/task/c1', previousNumber: 7, previousState: 'merged' as const },
        };
        const next = recordTaskPullRequestExtracted(ctx, 'c1', successor, { linkedPullRequest: SUCCESSOR_LINK })!;
        expect(next.linkedPullRequest).to.include({ number: 8, branch: 'qaap/task/c1-2' });
        expect(next.pullRequestWatch).to.include({ number: 8, state: 'watching' });
    });

    it('keeps the link and watch of another publication: only the finished task PR\'s link is handed over', () => {
        const unrelated = { owner: 'acme', repo: 'other', branch: 'feature/x', number: 99, state: 'open' as const };
        const finishedConv: QaapAgentConversation = {
            ...CONV, taskPullRequest: FINISHED_PREDECESSOR, linkedPullRequest: unrelated,
        };
        const { ctx } = fakeContext(finishedConv);
        const next = recordTaskPullRequestExtracted(ctx, 'c1', SUCCESSOR, { linkedPullRequest: SUCCESSOR_LINK })!;
        expect(next.linkedPullRequest).to.deep.equal(unrelated);
        expect(next.pullRequestWatch).to.equal(undefined);
    });

    it('never starts a second watch when the next PR is already watched (autofix armed on it)', () => {
        const armed = watchOn(8, 'watching', 'autofix');
        const finishedConv: QaapAgentConversation = {
            ...CONV,
            taskPullRequest: FINISHED_PREDECESSOR,
            linkedPullRequest: { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', number: 7, state: 'open' },
            pullRequestWatch: armed,
        };
        const { ctx } = fakeContext(finishedConv);
        const next = recordTaskPullRequestExtracted(ctx, 'c1', SUCCESSOR, { linkedPullRequest: SUCCESSOR_LINK })!;
        expect(next.linkedPullRequest?.number).to.equal(8);
        expect(next.pullRequestWatch).to.equal(armed);
    });

    it('records the task PR, links the thread and adds a timeline note', () => {
        const { ctx } = fakeContext(CONV);
        const next = recordTaskPullRequestExtracted(ctx, 'c1', {
            owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', state: 'awaiting-consent', updatedAt: 1,
        }, { traceNote: 'PR ready: allow Qaap to open PRs on acme/demo?' });
        expect(next?.taskPullRequest?.state).to.equal('awaiting-consent');
        expect(next?.messages[1].traceEvents?.at(-1)).to.deep.include({ type: 'error', message: 'PR ready: allow Qaap to open PRs on acme/demo?' });
    });
});
