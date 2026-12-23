// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES, type QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { QaapAgentConversation, QaapPendingUserMessage } from '../common/qaap-agent-conversation';
import { QAAP_COALESCE_WINDOW_MS } from './qaap-agent-conversation-store-constants';
import { drainPendingMessagesExtracted, queuedBatchFitCount } from './qaap-agent-conversation-store-render2';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

/** A valid-looking 32-hex attachment id for test `n`. */
function attachmentId(n: number): string {
    return n.toString(16).padStart(32, '0');
}

function ref(n: number, size = 10): QaapAgentAttachmentRef {
    return { id: attachmentId(n), name: `file-${n}.png`, mimeType: 'image/png', size };
}

function queued(index: number, refs: readonly QaapAgentAttachmentRef[] = []): QaapPendingUserMessage {
    return { id: `q${index}`, content: `message ${index}`, createdAt: index, ...(refs.length ? { attachments: refs } : {}) };
}

describe('queuedBatchFitCount', function (): void {
    it('takes every message when none carries attachments', () => {
        expect(queuedBatchFitCount([queued(0), queued(1), queued(2)])).to.equal(3);
    });

    it('stops before the merged attachments would exceed the per-message ref count (8)', () => {
        // 3 + 3 = 6 refs fit; a third message with 3 more would make 9.
        const queue = [queued(0, [ref(1), ref(2), ref(3)]), queued(1, [ref(4), ref(5), ref(6)]), queued(2, [ref(7), ref(8), ref(9)])];
        expect(queuedBatchFitCount(queue)).to.equal(2);
    });

    it('counts a ref shared by several queued messages once', () => {
        const shared = [ref(1), ref(2), ref(3), ref(4)];
        const queue = [queued(0, shared), queued(1, shared), queued(2, shared)];
        expect(queuedBatchFitCount(queue)).to.equal(3);
    });

    it('stops before the merged bytes would exceed the per-message byte total', () => {
        const half = Math.floor(QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES / 2) + 1;
        const queue = [queued(0, [ref(1, half)]), queued(1, [ref(2, half)]), queued(2)];
        expect(queuedBatchFitCount(queue)).to.equal(1);
    });

    it('gives a /plan message a turn of its own', () => {
        const plan = { ...queued(1), content: '/plan the login page' };
        expect(queuedBatchFitCount([queued(0), plan, queued(2)]), 'before it').to.equal(1);
        expect(queuedBatchFitCount([plan, queued(2)]), 'after it').to.equal(1);
    });

    it('keeps at least one message even when that message alone is over the caps', () => {
        const queue = [queued(0, Array.from({ length: 9 }, (_, index) => ref(index + 1)))];
        expect(queuedBatchFitCount(queue)).to.equal(1);
    });
});

describe('drainPendingMessagesExtracted batching', function (): void {
    this.timeout(10_000);

    /** A store context with just what the drain reads; `posted` records every turn the drain starts. */
    function contextWith(conv: QaapAgentConversation): { ctx: QaapAgentConversationStoreContext; posted: unknown[][]; current: () => QaapAgentConversation | undefined } {
        const conversations = new Map<string, QaapAgentConversation>([[conv.id, conv]]);
        const posted: unknown[][] = [];
        const ctx = {
            conversations,
            drainTimers: new Map<string, NodeJS.Timeout>(),
            fire: () => undefined,
            getActiveTaskIdsForConversation: () => [],
            postUserMessage: (...args: unknown[]) => {
                posted.push(args);
                return conversations.get(conv.id);
            },
        } as unknown as QaapAgentConversationStoreContext;
        return { ctx, posted, current: () => conversations.get(conv.id) };
    }

    function conversation(pendingUserMessages: QaapPendingUserMessage[]): QaapAgentConversation {
        return {
            id: 'conv-1',
            cwd: '/repo',
            agentId: 'claude',
            title: 'Chat',
            status: 'idle',
            createdAt: 0,
            updatedAt: 0,
            messages: [],
            pendingUserMessages,
        } as unknown as QaapAgentConversation;
    }

    /** The coalesce window is read at module load, so wait past it whatever its value. */
    async function settle(): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, QAAP_COALESCE_WINDOW_MS + 50));
    }

    it('merges only the messages that fit and leaves the rest queued, in order', async () => {
        const first = queued(0, [ref(1), ref(2), ref(3)]);
        const second = queued(1, [ref(4), ref(5), ref(6)]);
        const third = queued(2, [ref(7), ref(8), ref(9)]);
        const { ctx, posted, current } = contextWith(conversation([first, second, third]));

        drainPendingMessagesExtracted(ctx, 'conv-1');
        await settle();

        expect(posted).to.have.length(1);
        const options = posted[0][9] as { batchedFromMessageIds: string[]; attachments: QaapAgentAttachmentRef[] };
        expect(options.batchedFromMessageIds).to.deep.equal(['q0', 'q1']);
        expect(options.attachments.map(attachment => attachment.id)).to.deep.equal([1, 2, 3, 4, 5, 6].map(attachmentId));
        expect(current()?.pendingUserMessages?.map(message => message.id)).to.deep.equal(['q2']);
        expect(current()?.pendingUserMessages?.[0].attachments).to.deep.equal(third.attachments);
    });

    it('posts a single message with all its attachments when it alone fills the ref cap', async () => {
        const only = queued(0, Array.from({ length: 8 }, (_, index) => ref(index + 1)));
        const next = queued(1, [ref(20)]);
        const { ctx, posted, current } = contextWith(conversation([only, next]));

        drainPendingMessagesExtracted(ctx, 'conv-1');
        await settle();

        expect(posted).to.have.length(1);
        const options = posted[0][9] as { attachments: QaapAgentAttachmentRef[]; batchedFromMessageIds?: string[] };
        expect(options.batchedFromMessageIds).to.equal(undefined);
        expect(options.attachments).to.have.length(8);
        expect(current()?.pendingUserMessages?.map(message => message.id)).to.deep.equal(['q1']);
    });
});
