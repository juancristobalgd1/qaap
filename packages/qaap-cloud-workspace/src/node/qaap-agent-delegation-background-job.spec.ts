// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * A delegated child that ended its turn to wait for a `qaaq-bg` background job is not finished while the job runs
 * or its resume is pending; its report is the resumed turn's reply. A parent's Stop still stops such a child.
 */

import { expect } from 'chai';
import type { QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { toConversationSummary } from '../common/qaap-agent-conversation';
import { QaapAgentDelegationService, type QaapDelegationCallerContext } from './qaap-agent-delegation-service';
import { FakeStore, parentConversation, useDelegationFlag } from './test/qaap-agent-delegation-fake-store';

const CTX: QaapDelegationCallerContext = { parentConversationId: 'parent', ownerLogin: 'alice', parentTurnId: 'turn-1' };

const settleTicks = (ms = 40): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function job(state: QaapAgentBackgroundJob['state']): QaapAgentBackgroundJob {
    return { id: 'bg-1', command: 'npm install', startedAt: 1, state, logPath: '/tmp/qaap-bg-1.log' };
}

/** Replaces the child's background jobs and announces the change, like the job service does. */
function setJobs(store: FakeStore, childId: string, jobs: QaapAgentBackgroundJob[]): void {
    const next = { ...store.conversations.get(childId)!, backgroundJobs: jobs };
    store.conversations.set(childId, next);
    store.changes.fire({ type: 'updated', conversation: toConversationSummary(next) });
}

/** A service over `store`; `pendingResumes` stands for the background job service's resumes that wait. */
function startService(store: FakeStore, pendingResumes: Set<string>): QaapAgentDelegationService {
    const service = new QaapAgentDelegationService();
    let created = 0;
    Object.assign(service, {
        store,
        wakeDelayMs: 5,
        backgroundJobs: { hasPendingResume: (conversationId: string): boolean => pendingResumes.has(conversationId) },
        worktrees: {
            create: async () => {
                created++;
                return { worktreePath: `/wt/${Date.now()}-${created}`, branch: `qaap/worktree/t${created}` };
            },
            removeForDeletedConversation: async () => true,
            apply: async () => ({ ok: true }),
        },
    });
    (service as unknown as { init(): void }).init();
    return service;
}

describe('QaapAgentDelegationService with a child waiting for a background job', function (): void {
    this.timeout(15_000);
    useDelegationFlag();
    let store: FakeStore;

    beforeEach(() => {
        store = new FakeStore();
        store.conversations.set('parent', parentConversation({ status: 'idle', autoApprove: undefined, approvalPolicyId: undefined }));
    });

    it('a child whose job still runs, or whose resume is pending, is running and the wait does not return it', async () => {
        const pendingResumes = new Set<string>();
        const service = startService(store, pendingResumes);
        const childId = (await service.delegate(CTX, { prompt: 'install and test' })).child.childId;
        // The child ended its turn to wait for `qaaq-bg run npm install`.
        store.settle(childId, 'completed', 'The install runs in the background; I will be re-invoked when it finishes.');
        setJobs(store, childId, [job('running')]);
        expect(service.status(CTX, {}).children.find(child => child.childId === childId)!.state).to.equal('running');

        let returned = false;
        const waiting = service.wait(CTX, { childIds: [childId], mode: 'all', timeoutSec: 30 }).then(result => {
            returned = true;
            return result;
        });
        await settleTicks();
        expect(returned).to.equal(false);

        // The job ended; its resume is scheduled before the job record is announced (as the job service does), so
        // the waiter never sees a finished-looking child in between. Not finished yet.
        pendingResumes.add(childId);
        setJobs(store, childId, [job('succeeded')]);
        await settleTicks();
        expect(returned, 'a pending resume keeps the child running').to.equal(false);

        // The resume turn is posted and settles with the real result: that is the report.
        pendingResumes.delete(childId);
        store.postUserMessage(childId, 'The background job finished with exit code 0.');
        store.settle(childId, 'completed', 'Install finished: 1200 packages, tests pass.');
        const response = await waiting;
        expect(returned).to.equal(true);
        expect(response.timedOut).to.equal(false);
        expect(response.finished.map(report => report.childId)).to.deep.equal([childId]);
        expect(response.finished[0].summary).to.contain('Install finished: 1200 packages');
    });

    it('a parent Stop cancels a child that waits for its job, instead of leaving it to the finished-looking turn', async () => {
        const service = startService(store, new Set<string>());
        const childId = (await service.delegate(CTX, { prompt: 'install' })).child.childId;
        store.settle(childId, 'completed', 'Started the install in the background.');
        setJobs(store, childId, [job('running')]);

        store.userStop('parent');

        expect(store.cancelled).to.include(childId);
        expect(service.status(CTX, {}).children.find(child => child.childId === childId)!.state).to.equal('cancelled');
    });
});
