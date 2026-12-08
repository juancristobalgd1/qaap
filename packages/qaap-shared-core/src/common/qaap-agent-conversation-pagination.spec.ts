// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    conversationToSummary,
    mergeConversationTailWithLoadedOlder,
    mergeConversationWithOlderPage,
    type QaapAgentConversationDTO,
    type QaapAgentMessageDTO,
} from './qaap-agent-conversation-client';

function makeMsg(index: number): QaapAgentMessageDTO {
    return {
        id: `m-${index}`,
        role: index % 2 === 0 ? 'user' : 'agent',
        content: `Message ${index}`,
        createdAt: 1000 + index * 10,
    };
}

function makeConv(
    indices: number[],
    extras: Partial<QaapAgentConversationDTO> = {},
): QaapAgentConversationDTO {
    return {
        id: 'conv-1',
        cwd: '/workspace/demo',
        agentId: 'claude',
        title: 'Paginated thread',
        status: 'idle',
        createdAt: 1000,
        updatedAt: 5000,
        messages: indices.map(makeMsg),
        ...extras,
    };
}

describe('Qaap conversation pagination helpers', () => {

    it('preserves totalMessageCount in conversationToSummary for paginated tail DTOs', () => {
        const paginated = makeConv([70, 71, 72], {
            totalMessageCount: 73,
            oldestLoadedIndex: 70,
            hasOlderMessages: true,
        });
        const summary = conversationToSummary(paginated);
        expect(summary.messageCount).to.equal(73);
    });

    it('prepends older pages without losing newer streaming tail messages and deduplicates ids', () => {
        const current = makeConv([60, 61, 62, 63], {
            totalMessageCount: 64,
            oldestLoadedIndex: 60,
            hasOlderMessages: true,
        });
        const { conversation: merged, prependedCount } = mergeConversationWithOlderPage(current, {
            conversationId: 'conv-1',
            messages: [makeMsg(30), makeMsg(31), makeMsg(60)],
            totalMessageCount: 63,
            oldestLoadedIndex: 30,
            hasOlderMessages: true,
            nextBeforeMessageId: 'm-30',
        });
        expect(prependedCount).to.equal(2);
        expect(merged.messages.map(m => m.id)).to.deep.equal(['m-30', 'm-31', 'm-60', 'm-61', 'm-62', 'm-63']);
        expect(merged.oldestLoadedIndex).to.equal(30);
        expect(merged.hasOlderMessages).to.equal(true);
        expect(merged.totalMessageCount).to.equal(64);
    });

    it('preserves already-loaded older prefix when a paginated tail refresh arrives', () => {
        const existing = makeConv([20, 21, 50, 51, 52], {
            totalMessageCount: 53,
            oldestLoadedIndex: 20,
            hasOlderMessages: true,
        });
        const freshTail = makeConv([50, 51, 52, 53], {
            totalMessageCount: 54,
            oldestLoadedIndex: 50,
            hasOlderMessages: true,
        });
        const merged = mergeConversationTailWithLoadedOlder(existing, freshTail);
        expect(merged.messages.map(m => m.id)).to.deep.equal(['m-20', 'm-21', 'm-50', 'm-51', 'm-52', 'm-53']);
        expect(merged.hasOlderMessages).to.equal(true);
        expect(merged.totalMessageCount).to.equal(54);
    });

    it('replaces cleanly when conversation history shrank (e.g., rewind)', () => {
        const existing = makeConv([20, 21, 50, 51, 52], {
            totalMessageCount: 53,
            oldestLoadedIndex: 20,
            hasOlderMessages: true,
        });
        const rewound = makeConv([0, 1, 2], {
            totalMessageCount: 3,
            oldestLoadedIndex: 0,
            hasOlderMessages: false,
        });
        const merged = mergeConversationTailWithLoadedOlder(existing, rewound);
        expect(merged.messages.map(m => m.id)).to.deep.equal(['m-0', 'm-1', 'm-2']);
        expect(merged.hasOlderMessages).to.equal(false);
    });

    it('replaces instead of creating a gap when the refreshed tail does not overlap cached history', () => {
        const existing = makeConv([70, 71, 72], {
            totalMessageCount: 100,
            oldestLoadedIndex: 70,
            hasOlderMessages: true,
        });
        const freshTail = makeConv([170, 171, 172], {
            totalMessageCount: 200,
            oldestLoadedIndex: 170,
            hasOlderMessages: true,
        });
        const merged = mergeConversationTailWithLoadedOlder(existing, freshTail);
        expect(merged.messages.map(m => m.id)).to.deep.equal(['m-170', 'm-171', 'm-172']);
        expect(merged.oldestLoadedIndex).to.equal(170);
        expect(merged.hasOlderMessages).to.equal(true);
        expect(merged.totalMessageCount).to.equal(200);
    });
});
