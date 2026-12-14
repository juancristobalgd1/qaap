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
