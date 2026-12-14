// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapCreateAgentConversationRequest } from '../common/qaap-agent-conversation';
import type { QaapDelegationCallerContext } from './qaap-agent-delegation-service';
import { FakeStore, makeService, parentConversation, useDelegationFlag } from './test/qaap-agent-delegation-fake-store';

const CTX: QaapDelegationCallerContext = { parentConversationId: 'parent', ownerLogin: 'alice', parentTurnId: 'turn-1' };
const ATTACHMENT = { id: 'a'.repeat(32), name: 'spec.png', mimeType: 'image/png', size: 12 };

describe('QaapAgentDelegationService child attachments', function (): void {
    this.timeout(15_000);
    useDelegationFlag();

    it('gives the child the parent latest user message attachments as its own references', async () => {
        const store = new FakeStore();
        store.conversations.set('parent', parentConversation({
            messages: [{ id: 'turn-1', role: 'user', content: 'split this', createdAt: 0, attachments: [ATTACHMENT] }],
        }));
        const created: QaapCreateAgentConversationRequest[] = [];
        const originalCreate = store.create.bind(store);
        store.create = (request: QaapCreateAgentConversationRequest, owner?: string) => {
            created.push(request);
            return originalCreate(request, owner);
        };
        const { service } = makeService(store);

        await service.delegate(CTX, { prompt: 'do a part', isolation: 'worktree' });

        expect(created).to.have.length(1);
        expect(created[0].messageAttachments).to.deep.equal([ATTACHMENT]);
    });

    it('sends no attachments when the parent message carries none', async () => {
        const store = new FakeStore();
        store.conversations.set('parent', parentConversation());
        const created: QaapCreateAgentConversationRequest[] = [];
        const originalCreate = store.create.bind(store);
        store.create = (request: QaapCreateAgentConversationRequest, owner?: string) => {
            created.push(request);
            return originalCreate(request, owner);
        };
        const { service } = makeService(store);

        await service.delegate(CTX, { prompt: 'do a part', isolation: 'worktree' });

        expect(created).to.have.length(1);
        expect(created[0].messageAttachments).to.equal(undefined);
    });
});

describe('QaapAgentDelegationService queued child attachments', function (): void {
    this.timeout(15_000);
    useDelegationFlag();
    const OTHER = { id: 'b'.repeat(32), name: 'other.png', mimeType: 'image/png', size: 7 };
    let savedMaxConcurrent: string | undefined;

    beforeEach(() => {
        savedMaxConcurrent = process.env.QAAP_DELEGATE_MAX_CONCURRENT;
        // One slot: the second child is queued behind the first.
        process.env.QAAP_DELEGATE_MAX_CONCURRENT = '1';
    });

    afterEach(() => {
        if (savedMaxConcurrent === undefined) {
            delete process.env.QAAP_DELEGATE_MAX_CONCURRENT;
        } else {
            process.env.QAAP_DELEGATE_MAX_CONCURRENT = savedMaxConcurrent;
        }
    });

    it('snapshots the parent attachments on the queued child and posts that snapshot at drain time', async () => {
        const store = new FakeStore();
        store.conversations.set('parent', parentConversation({
            messages: [{ id: 'turn-1', role: 'user', content: 'split this', createdAt: 0, attachments: [ATTACHMENT] }],
        }));
        const { service } = makeService(store);

        const first = (await service.delegate(CTX, { prompt: 'one', isolation: 'worktree' })).child.childId;
        const second = (await service.delegate(CTX, { prompt: 'two', isolation: 'worktree' })).child.childId;
        expect(store.get(second)!.delegation!.pendingAttachments).to.deep.equal([ATTACHMENT]);

        // The parent posts a newer user message before the queued child drains: the drain must not pick it up.
        const parent = store.get('parent')!;
        store.conversations.set('parent', {
            ...parent,
            messages: [...parent.messages, { id: 'turn-2', role: 'user', content: 'something else', createdAt: 1, attachments: [OTHER] }],
        });

        store.settle(first);

        const posted = store.posted.filter(post => post.id === second);
        expect(posted).to.have.length(1);
        expect(posted[0].internal?.attachments).to.deep.equal([ATTACHMENT]);
        expect(store.get(second)!.delegation!.pendingAttachments).to.equal(undefined);
    });

    it('queues no attachments when the parent turn carries none', async () => {
        const store = new FakeStore();
        store.conversations.set('parent', parentConversation());
        const { service } = makeService(store);

        const first = (await service.delegate(CTX, { prompt: 'one', isolation: 'worktree' })).child.childId;
        const second = (await service.delegate(CTX, { prompt: 'two', isolation: 'worktree' })).child.childId;
        expect(store.get(second)!.delegation!.pendingAttachments).to.equal(undefined);

        store.settle(first);

        const posted = store.posted.filter(post => post.id === second);
        expect(posted).to.have.length(1);
        expect(posted[0].internal?.attachments).to.equal(undefined);
    });
});
