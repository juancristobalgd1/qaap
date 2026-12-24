// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import { clearStaleSecretPendingFlag, transcriptThreadsMayAsk } from './mobile-projects-transcript-live-ui-timeline';

describe('clearStaleSecretPendingFlag (approval poll)', () => {
    const NOW = Date.now();

    function contextWith(conv: Record<string, unknown>): { host: { transcriptLastConv: Record<string, unknown> } } {
        return { host: { transcriptLastConv: conv } };
    }

    /** A `kind: 'secret'` approval of conversation c1 that expires in a minute, unless `over` says otherwise. */
    function secretCard(over: Record<string, unknown>): QaapAgentApprovalRequestDTO {
        return { id: 'card', kind: 'secret', conversationId: 'c1', secret: { expiresAt: NOW + 60_000 }, ...over } as unknown as QaapAgentApprovalRequestDTO;
    }

    it('clears a flag that no live secret card of the open conversation backs', () => {
        const ctx = contextWith({ id: 'c1', secretRequestPending: true });
        clearStaleSecretPendingFlag(ctx as never, []);
        expect(ctx.host.transcriptLastConv.secretRequestPending).to.equal(undefined);
    });

    it('clears it when the only card belongs to another conversation', () => {
        const ctx = contextWith({ id: 'c1', secretRequestPending: true });
        clearStaleSecretPendingFlag(ctx as never, [secretCard({ conversationId: 'c9' })]);
        expect(ctx.host.transcriptLastConv.secretRequestPending).to.equal(undefined);
    });

    it('clears it when the card has expired', () => {
        const ctx = contextWith({ id: 'c1', secretRequestPending: true });
        clearStaleSecretPendingFlag(ctx as never, [secretCard({ secret: { expiresAt: NOW - 1 } })]);
        expect(ctx.host.transcriptLastConv.secretRequestPending).to.equal(undefined);
    });

    it('keeps the flag while a live card of the open conversation, or of a helper of it, waits', () => {
        const own = contextWith({ id: 'c1', secretRequestPending: true });
        clearStaleSecretPendingFlag(own as never, [secretCard({})]);
        expect(own.host.transcriptLastConv.secretRequestPending).to.equal(true);

        const helper = contextWith({ id: 'c1', secretRequestPending: true });
        clearStaleSecretPendingFlag(helper as never, [secretCard({ conversationId: 'c2', parentConversationId: 'c1' })]);
        expect(helper.host.transcriptLastConv.secretRequestPending).to.equal(true);
    });

    it('leaves a conversation without the flag untouched, the same object', () => {
        const conv = { id: 'c1' };
        const ctx = contextWith(conv);
        clearStaleSecretPendingFlag(ctx as never, []);
        expect(ctx.host.transcriptLastConv).to.equal(conv);
    });
});

describe('transcriptThreadsMayAsk (approval poll)', () => {

    it('keeps asking for cards while a thread of the open chat works, or its card is still on screen', () => {
        const chat = { id: 'chat' } as never;
        const ctx = (summaries: object[], cachedAgentApprovals: object[] = []): never =>
            ({ host: { cachedAgentApprovals, conversations: { listAllSummaries: () => summaries } } }) as never;
        expect(transcriptThreadsMayAsk(ctx([{ openedFromId: 'chat', status: 'streaming' }]), chat)).to.equal(true);
        expect(transcriptThreadsMayAsk(ctx([{ openedFromId: 'chat', status: 'idle' }, { openedFromId: 'x', status: 'streaming' }]), chat)).to.equal(false);
        expect(transcriptThreadsMayAsk(ctx([], [{ fromThread: true, parentConversationId: 'chat' }]), chat)).to.equal(true);
        expect(transcriptThreadsMayAsk({ host: { cachedAgentApprovals: [] } } as never, chat)).to.equal(false);
    });
});
