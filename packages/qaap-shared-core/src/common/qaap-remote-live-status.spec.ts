// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    conversationToSummary,
    getConversation,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from './qaap-agent-conversation-client';
import { QaapThreadStore } from './qaap-thread-store';

/** A task the phone started on a computer that runs it now (`doc/qaap-move-to-device-handoff.md`). */
const MOVED = { state: 'local', epoch: 2, movedToDevice: { deviceId: 'pc-1', at: 1 } };
const LIVE = { running: true, title: 'Release', updatedAt: 20, seq: 4, at: 1_000 };

describe('status of a task that runs on a linked computer', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('is streaming in the thread store while the live state runs, and idle again once it stopped (snapshot path)', () => {
        const store = new QaapThreadStore();
        const summary = (live: typeof LIVE | undefined): QaapAgentConversationSummaryDTO => ({
            id: 'c1', cwd: '/repo', title: 'Release', status: 'idle', updatedAt: 20, messageCount: 3,
            handoff: live ? { ...MOVED, live } : MOVED,
        }) as unknown as QaapAgentConversationSummaryDTO;
        store.upsertSummary(summary(LIVE));
        expect(store.getSummary('c1')?.status).to.equal('streaming');
        store.upsertSummary(summary({ ...LIVE, running: false, seq: 5 }));
        expect(store.getSummary('c1')?.status).to.equal('idle');
    });

    it('is streaming in a loaded document while the live state runs (document path)', async () => {
        const document = { id: 'remote-status-doc', cwd: '/repo', title: 'Release', status: 'idle', messages: [], handoff: { ...MOVED, live: LIVE } };
        globalThis.fetch = (async () => Response.json(document)) as typeof fetch;
        const loaded = await getConversation('remote-status-doc');
        expect(loaded.status).to.equal('streaming');
        expect(loaded.handoff?.live).to.deep.equal(LIVE);
    });

    it('keeps the live state in the summary built from a document', () => {
        const document = { id: 'c2', cwd: '/repo', title: 'Release', status: 'idle', messages: [], handoff: { ...MOVED, live: LIVE } } as unknown as QaapAgentConversationDTO;
        expect(conversationToSummary(document).handoff?.live).to.deep.equal(LIVE);
    });
});
