// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapDelegateRequest } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentDelegationService, type QaapDelegationCallerContext } from './qaap-agent-delegation-service';
import { FakeStore, makeService, parentConversation, useDelegationFlag } from './test/qaap-agent-delegation-fake-store';

const CTX: QaapDelegationCallerContext = { parentConversationId: 'parent', ownerLogin: 'alice', parentTurnId: 'turn-1' };
const RESTART_NOTE_PART = 'already delegated before the server restarted';

function delegateRequest(prompt = 'audit the parser', extra: Partial<QaapDelegateRequest> = {}): QaapDelegateRequest {
    return { prompt, isolation: 'worktree', ...extra };
}

/** Children of the parent in the store. */
function delegatedChildren(store: FakeStore): string[] {
    return [...store.conversations.values()].filter(conv => conv.delegation !== undefined).map(conv => conv.id);
}

/** Simulates a backend restart on the same store: a new service whose process started after the children were made. */
function restartedService(store: FakeStore): QaapAgentDelegationService {
    const { service } = makeService(store);
    Object.assign(service, { bootAt: Date.now() + 60_000 });
    return service;
}

describe('QaapAgentDelegationService delegate after a backend restart', function (): void {
    this.timeout(15_000);
    useDelegationFlag();
    let store: FakeStore;
    let service: QaapAgentDelegationService;

    beforeEach(() => {
        delete process.env.QAAP_DELEGATE_MAX_CONCURRENT;
        store = new FakeStore();
        store.conversations.set('parent', parentConversation());
        ({ service } = makeService(store));
    });

    it('an identical second delegate within one process life creates a second child', async () => {
        const first = (await service.delegate(CTX, delegateRequest())).child.childId;

        const second = await service.delegate(CTX, delegateRequest());

        expect(second.child.childId).to.not.equal(first);
        expect(second.note).to.equal(undefined);
        expect(delegatedChildren(store)).to.have.length(2);
    });

    it('after a restart, the resumed turn gets the child the previous process made instead of a duplicate', async () => {
        const original = (await service.delegate(CTX, delegateRequest())).child.childId;

        const resumed = await restartedService(store).delegate(CTX, delegateRequest());

        expect(resumed.child.childId).to.equal(original);
        expect(resumed.note).to.contain(RESTART_NOTE_PART);
        expect(delegatedChildren(store)).to.deep.equal([original]);
    });

    it('a child handed back once is not handed back again: a second identical delegate after the restart makes a new child', async () => {
        const original = (await service.delegate(CTX, delegateRequest())).child.childId;
        const resumed = restartedService(store);
        await resumed.delegate(CTX, delegateRequest());

        const again = await resumed.delegate(CTX, delegateRequest());

        expect(again.child.childId).to.not.equal(original);
        expect(again.note).to.equal(undefined);
        expect(delegatedChildren(store)).to.have.length(2);
    });

    it('matches a child made before digests were recorded by its first message', async () => {
        const original = (await service.delegate(CTX, delegateRequest())).child.childId;
        const conv = store.conversations.get(original)!;
        store.conversations.set(original, { ...conv, delegation: { ...conv.delegation!, promptDigest: undefined } });

        const resumed = await restartedService(store).delegate(CTX, delegateRequest());

        expect(resumed.child.childId).to.equal(original);
        expect(resumed.note).to.contain(RESTART_NOTE_PART);
    });

    it('a different prompt, isolation or turn is a new child after a restart', async () => {
        const original = (await service.delegate(CTX, delegateRequest())).child.childId;
        const resumed = restartedService(store);

        const otherPrompt = await resumed.delegate(CTX, delegateRequest('audit the lexer'));
        const otherIsolation = await resumed.delegate(CTX, delegateRequest('audit the parser', { isolation: 'readonly' }));
        const otherTurn = await resumed.delegate({ ...CTX, parentTurnId: 'turn-2' }, delegateRequest());

        expect(new Set([original, otherPrompt.child.childId, otherIsolation.child.childId, otherTurn.child.childId])).to.have.length(4);
        expect(otherPrompt.note).to.equal(undefined);
    });

    it('a discarded child is not handed back after a restart', async () => {
        const original = (await service.delegate(CTX, delegateRequest())).child.childId;
        const conv = store.conversations.get(original)!;
        store.conversations.set(original, { ...conv, delegation: { ...conv.delegation!, discardedAt: 7 } });

        const resumed = await restartedService(store).delegate(CTX, delegateRequest());

        expect(resumed.child.childId).to.not.equal(original);
        expect(resumed.note).to.equal(undefined);
    });
});
