// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_AGENT_DELEGATION_MAX_CHILDREN_PER_TURN,
    type QaapDelegateRequest,
} from '../common/qaap-agent-delegation-protocol';
import { QaapAgentDelegationService, type QaapDelegationCallerContext } from './qaap-agent-delegation-service';
import { FakeStore, makeService, parentConversation, useDelegationFlag } from './test/qaap-agent-delegation-fake-store';

const CTX: QaapDelegationCallerContext = { parentConversationId: 'parent', ownerLogin: 'alice', parentTurnId: 'turn-1' };
const LANDED_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const FOLLOW_UP_HEADER = '[qaaq] Follow-up from the parent agent. You keep your previous work and context in this workspace.';

const settleTicks = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function delegateRequest(prompt = 'do a part', extra: Partial<QaapDelegateRequest> = {}): QaapDelegateRequest {
    return { prompt, isolation: 'worktree', ...extra };
}

/** The error code of a rejected promise, or `undefined` when it resolved. */
async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
    try {
        await promise;
        return undefined;
    } catch (error) {
        return (error as { code?: string }).code ?? String(error);
    }
}

describe('QaapAgentDelegationService.send (qaaq_task_send)', function (): void {
    this.timeout(15_000);
    useDelegationFlag();
    let store: FakeStore;
    let service: QaapAgentDelegationService;
    let restores: Array<Record<string, unknown>>;
    let restoreResult: 'exists' | 'restored' | 'unavailable';
    let created: number;

    beforeEach(() => {
        delete process.env.QAAP_DELEGATE_MAX_CONCURRENT;
        store = new FakeStore();
        store.conversations.set('parent', parentConversation());
        ({ service } = makeService(store));
        restores = [];
        restoreResult = 'restored';
        created = 0;
        // Worktrees are not on disk in these specs: the stub hands out a path and branch per child, and records restores.
        Object.assign(service, {
            worktrees: {
                create: async () => {
                    created++;
                    return { worktreePath: `/wt/${created}`, branch: `qaap/worktree/t${created}` };
                },
                restoreWorktree: async (input: Record<string, unknown>) => {
                    restores.push(input);
                    return restoreResult;
                },
                removeForDeletedConversation: async () => true,
            },
        });
    });

    /** Starts a child and returns its id. */
    async function startChild(context: QaapDelegationCallerContext = CTX, request: QaapDelegateRequest = delegateRequest()): Promise<string> {
        return (await service.delegate(context, request)).child.childId;
    }

    /** Sets fields of a child's durable delegation record (what a previous apply or discard would have written). */
    function patchDelegation(childId: string, patch: Record<string, unknown>): void {
        const conv = store.conversations.get(childId)!;
        store.conversations.set(childId, { ...conv, delegation: { ...conv.delegation!, ...patch } as typeof conv.delegation });
    }

    it('continues a finished child in the same conversation, with a header and the new instruction', async () => {
        const childId = await startChild();
        store.settle(childId);

        const response = await service.send(CTX, { childId, prompt: 'now check the lexer' });

        expect(response.child.childId).to.equal(childId);
        expect(response.child.state).to.equal('running');
        const posted = store.posted.filter(post => post.id === childId);
        expect(posted).to.have.length(2);
        expect(posted[1].content).to.equal(`${FOLLOW_UP_HEADER}\n\nnow check the lexer`);
        const conv = store.conversations.get(childId)!;
        expect(conv.delegation?.pendingPrompt).to.equal(undefined);
        expect(conv.delegation?.baseSha).to.equal('base-sha');
    });

    it('refuses a child that is still running, and says to wait or cancel it first', async () => {
        const childId = await startChild();
        expect(await errorCode(service.send(CTX, { childId, prompt: 'more' }))).to.equal('invalid-request');
        expect(store.posted.filter(post => post.id === childId)).to.have.length(1);
    });

    it('refuses a discarded child, which cannot be continued', async () => {
        const childId = await startChild();
        store.settle(childId);
        patchDelegation(childId, { discardedAt: 5, worktreeCollectedAt: 5 });
        expect(await errorCode(service.send(CTX, { childId, prompt: 'more' }))).to.equal('invalid-request');
    });

    it('refuses a worktree child on a read-only turn, and continues a readonly child with its read-only reminder', async () => {
        const worktreeChild = await startChild();
        store.settle(worktreeChild);
        expect(await errorCode(service.send({ ...CTX, readOnlyTurn: true }, { childId: worktreeChild, prompt: 'more' }))).to.equal('forbidden');

        const readonlyChild = await startChild(CTX, delegateRequest('look only', { isolation: 'readonly' }));
        store.settle(readonlyChild);
        await service.send({ ...CTX, readOnlyTurn: true }, { childId: readonlyChild, prompt: 'look again' });
        const posted = store.posted.filter(post => post.id === readonlyChild).at(-1)!;
        expect(posted.content).to.equal(`${FOLLOW_UP_HEADER}\n\nlook again\n\nYou may read the workspace but must not change it.`);
    });

    it('queues the follow-up while the concurrency cap is full, reports it queued, and starts it when a slot frees', async () => {
        const first = await startChild();
        const second = await startChild();
        await startChild();
        store.settle(first);
        // The finished child's slot is taken by a fourth child, so the cap (3 running) is full again.
        await startChild();

        const response = await service.send(CTX, { childId: first, prompt: 'again' });

        expect(response.child.state).to.equal('queued');
        expect(service.status(CTX, { childId: first }).children[0].state).to.equal('queued');
        expect(store.posted.filter(post => post.id === first)).to.have.length(1);

        store.settle(second);
        expect(store.posted.filter(post => post.id === first)).to.have.length(2);
        expect(service.status(CTX, { childId: first }).children[0].state).to.equal('running');
    });

    it('restores a collected worktree at its path and branch from the applied commit, and makes that commit the next apply base', async () => {
        const childId = await startChild();
        store.settle(childId);
        patchDelegation(childId, { appliedAt: 3, appliedHeadSha: LANDED_SHA, worktreeCollectedAt: 4 });

        await service.send(CTX, { childId, prompt: 'fix the rest' });

        expect(restores).to.deep.equal([{
            worktreePath: '/wt/1', branch: 'qaap/worktree/t1', baseCwd: '/repo', ownerLogin: 'alice', startPoint: LANDED_SHA,
        }]);
        const delegation = store.conversations.get(childId)!.delegation!;
        expect(delegation.appliedAt).to.equal(undefined);
        expect(delegation.appliedHeadSha).to.equal(undefined);
        expect(delegation.worktreeCollectedAt).to.equal(undefined);
        expect(delegation.baseSha).to.equal(LANDED_SHA);
    });

    it('refuses to continue when the worktree cannot be restored, and starts nothing', async () => {
        const childId = await startChild();
        store.settle(childId);
        patchDelegation(childId, { worktreeCollectedAt: 4 });
        restoreResult = 'unavailable';

        expect(await errorCode(service.send(CTX, { childId, prompt: 'more' }))).to.equal('internal');
        expect(store.posted.filter(post => post.id === childId)).to.have.length(1);
    });

    it('counts the child against the turn cap when it joins a turn, and not when it already belongs to the turn', async () => {
        const older = await startChild({ ...CTX, parentTurnId: 'turn-old' });
        store.settle(older);
        const laterTurn = { ...CTX, parentTurnId: 'turn-2' };
        const inTurn: string[] = [];
        for (let index = 0; index < QAAP_AGENT_DELEGATION_MAX_CHILDREN_PER_TURN; index++) {
            inTurn.push(await startChild(laterTurn, delegateRequest(`part ${index}`)));
        }

        expect(await errorCode(service.send(laterTurn, { childId: older, prompt: 'more' }))).to.equal('limit-reached');

        store.settle(inTurn[0]);
        const again = await service.send(laterTurn, { childId: inTurn[0], prompt: 'follow up' });
        expect(again.child.childId).to.equal(inTurn[0]);
    });

    it('posts the follow-up with the parent\'s current approval policy, not the one the child was created under', async () => {
        store.conversations.set('parent', { ...store.conversations.get('parent')!, autoApprove: true });
        const childId = await startChild();
        store.settle(childId);
        store.conversations.set('parent', {
            ...store.conversations.get('parent')!,
            autoApprove: false,
            approvalPolicyId: 'request-approval',
            toolApprovalRules: { shell: true, network: false },
        });

        await service.send(CTX, { childId, prompt: 'now check the lexer' });

        const followUp = store.posted.filter(post => post.id === childId).at(-1)!;
        expect(followUp.content).to.equal(`${FOLLOW_UP_HEADER}\n\nnow check the lexer`);
        expect(followUp.autoApprove).to.equal(false);
        expect(followUp.approvalPolicyId).to.equal('request-approval');
        expect(followUp.toolApprovalRules).to.deep.equal({ shell: true, network: false });
    });

    it('refuses a follow-up to a child whose agent cannot ask when the parent now requires approval, and queues nothing', async () => {
        store.conversations.set('parent', { ...store.conversations.get('parent')!, autoApprove: true });
        // `qwen` is the agent the harness specs report as `cannot-ask`.
        const childId = await startChild(CTX, delegateRequest('look around', { agent: 'qwen' }));
        store.settle(childId);
        store.conversations.set('parent', { ...store.conversations.get('parent')!, autoApprove: false });
        const postsBefore = store.posted.filter(post => post.id === childId).length;

        expect(await errorCode(service.send(CTX, { childId, prompt: 'more' }))).to.equal('unsupported-agent');
        expect(store.conversations.get(childId)!.delegation?.pendingPrompt).to.equal(undefined);
        expect(store.posted.filter(post => post.id === childId)).to.have.length(postsBefore);
    });

    it('refuses a follow-up when the parent is stopped while the child worktree is being restored, and queues nothing', async () => {
        const childId = await startChild();
        store.settle(childId);
        patchDelegation(childId, { worktreeCollectedAt: 4 });
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => { release = resolve; });
        Object.assign((service as unknown as { worktrees: object }).worktrees, {
            restoreWorktree: async () => {
                await gate;
                return 'restored';
            },
        });

        const pending = service.send(CTX, { childId, prompt: 'more' });
        await settleTicks();
        store.userStop('parent');
        release();

        expect(await errorCode(pending)).to.equal('invalid-request');
        expect(store.conversations.get(childId)!.delegation?.pendingPrompt).to.equal(undefined);
        expect(store.posted.filter(post => post.id === childId)).to.have.length(1);
    });
});
