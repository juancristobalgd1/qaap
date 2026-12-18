// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapChildApplyResponse, QaapDelegateRequest } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentDelegationService, type QaapDelegationCallerContext } from './qaap-agent-delegation-service';
import { FakeStore, makeService, parentConversation, useDelegationFlag } from './test/qaap-agent-delegation-fake-store';

const CTX: QaapDelegationCallerContext = { parentConversationId: 'parent', ownerLogin: 'alice', parentTurnId: 'turn-1' };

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

/** The refusal reason of a child_apply response, or `undefined` when it succeeded. */
function refusalOf(response: QaapChildApplyResponse): string | undefined {
    return response.ok ? undefined : response.reason;
}

describe('QaapAgentDelegationService child_apply discard and terminal cleanup', function (): void {
    this.timeout(15_000);
    useDelegationFlag();
    let store: FakeStore;
    let service: QaapAgentDelegationService;
    let removals: Array<Record<string, unknown>>;
    let removeResult: boolean;
    let closedTerminals: string[];
    let terminalCloseFails: boolean;

    beforeEach(() => {
        delete process.env.QAAP_DELEGATE_MAX_CONCURRENT;
        store = new FakeStore();
        store.conversations.set('parent', parentConversation());
        ({ service } = makeService(store));
        removals = [];
        removeResult = true;
        closedTerminals = [];
        terminalCloseFails = false;
        let created = 0;
        // Worktrees are not on disk in these specs: the stub hands out a path and branch per child and records removals.
        Object.assign(service, {
            worktrees: {
                create: async () => {
                    created++;
                    return { worktreePath: `/wt/${created}`, branch: `qaap/worktree/t${created}` };
                },
                restoreWorktree: async () => 'restored',
                removeForDeletedConversation: async (input: Record<string, unknown>) => {
                    removals.push(input);
                    return removeResult;
                },
            },
            agentTerminals: {
                closeConversationTerminals: async (conversationId: string) => {
                    if (terminalCloseFails) {
                        throw new Error('pty gone');
                    }
                    closedTerminals.push(conversationId);
                    return 1;
                },
            },
        });
    });

    async function startChild(request: QaapDelegateRequest = delegateRequest()): Promise<string> {
        return (await service.delegate(CTX, request)).child.childId;
    }

    it('discards a finished worktree child: its worktree and branch are removed, and it is marked discarded', async () => {
        const childId = await startChild();
        store.settle(childId);

        const response = await service.childApply(CTX, { childId, mode: 'discard' });

        expect(response).to.deep.equal({ ok: true, mode: 'discard', files: [], conflicts: [] });
        expect(removals).to.deep.equal([{ worktreePath: '/wt/1', branch: 'qaap/worktree/t1', baseCwd: '/repo' }]);
        const delegation = store.conversations.get(childId)!.delegation!;
        expect(delegation.discardedAt).to.be.a('number');
        expect(delegation.worktreeCollectedAt).to.be.a('number');
    });

    it('stops the terminals the child opened before it removes the worktree', async () => {
        const childId = await startChild();
        store.settle(childId);

        await service.childApply(CTX, { childId, mode: 'discard' });

        expect(closedTerminals).to.deep.equal([childId]);
    });

    it('discards a failed child too, and refuses a running one as not-terminal', async () => {
        const running = await startChild();
        const failed = await startChild();
        store.settle(failed, 'failed');

        expect(refusalOf(await service.childApply(CTX, { childId: running, mode: 'discard' }))).to.equal('not-terminal');
        expect(refusalOf(await service.childApply(CTX, { childId: failed, mode: 'discard' }))).to.equal(undefined);
    });

    it('refuses to discard a readonly child, which has no worktree', async () => {
        const childId = await startChild(delegateRequest('look only', { isolation: 'readonly' }));
        store.settle(childId);

        expect(refusalOf(await service.childApply(CTX, { childId, mode: 'discard' }))).to.equal('readonly-child');
        expect(removals).to.deep.equal([]);
    });

    it('refuses a second discard, and refuses apply and merge of a discarded child; send refuses it too', async () => {
        const childId = await startChild();
        store.settle(childId);
        await service.childApply(CTX, { childId, mode: 'discard' });

        expect(refusalOf(await service.childApply(CTX, { childId, mode: 'discard' }))).to.equal('discarded');
        expect(refusalOf(await service.childApply(CTX, { childId }))).to.equal('discarded');
        expect(refusalOf(await service.childApply(CTX, { childId, mode: 'merge' }))).to.equal('discarded');
        expect(await errorCode(service.send(CTX, { childId, prompt: 'more' }))).to.equal('invalid-request');
        expect(removals).to.have.length(1);
    });

    it('changes nothing when the worktree cannot be removed', async () => {
        const childId = await startChild();
        store.settle(childId);
        removeResult = false;

        expect(refusalOf(await service.childApply(CTX, { childId, mode: 'discard' }))).to.equal('failed');
        const delegation = store.conversations.get(childId)!.delegation!;
        expect(delegation.discardedAt).to.equal(undefined);
        expect(delegation.worktreeCollectedAt).to.equal(undefined);
    });

    it('still discards when closing the child terminals fails', async () => {
        const childId = await startChild();
        store.settle(childId);
        terminalCloseFails = true;

        expect(refusalOf(await service.childApply(CTX, { childId, mode: 'discard' }))).to.equal(undefined);
        expect(store.conversations.get(childId)!.delegation?.discardedAt).to.be.a('number');
    });

    it('stopping a child closes the terminals its agent opened', async () => {
        const childId = await startChild();

        service.cancel(CTX, { childId });
        await new Promise(resolve => setImmediate(resolve));

        expect(closedTerminals).to.deep.equal([childId]);
        expect(store.conversations.get(childId)!.delegation?.cancelRequested).to.equal(true);
    });

    it('a failing terminal close does not stop the child from being cancelled', async () => {
        const childId = await startChild();
        terminalCloseFails = true;

        const response = service.cancel(CTX, { childId });
        await new Promise(resolve => setImmediate(resolve));

        expect(response.child.state).to.equal('cancelled');
    });
});
