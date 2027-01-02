// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import { buildAutoApprovePatch } from '../common/mobile-projects-auto-approve-patch';
import { MobileProjectsConversationActionsUi, type MobileProjectsConversationActionsHost } from './mobile-projects-conversation-actions-ui';

disableImportJSDOM();

/** The Auto-approve switch saves the switch and the approval policy together, so the chip never disagrees with it. */
describe('mobile-projects-conversation-actions-ui auto-approve patch', () => {

    it('switch off sends autoApprove false and request-approval', () => {
        expect(buildAutoApprovePatch(false)).to.deep.equal({ autoApprove: false, approvalPolicyId: 'request-approval' });
    });

    it('switch on sends autoApprove true and approve-for-me', () => {
        expect(buildAutoApprovePatch(true)).to.deep.equal({ autoApprove: true, approvalPolicyId: 'approve-for-me' });
    });
});

describe('mobile-projects-conversation-actions-ui bounded payloads', () => {
    let savedFetch: typeof globalThis.fetch;

    beforeEach(() => {
        savedFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = savedFetch;
    });

    it('onContinueConversation requests replyTail and prefers the server-computed summary', async () => {
        const calls: Array<{ url: string; method?: string }> = [];
        const serverSummary = {
            id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Server title',
            status: 'streaming', createdAt: 1, updatedAt: 9, messageCount: 200,
        } as QaapAgentConversationSummaryDTO;
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            calls.push({ url: String(url), method: init?.method });
            return new Response(JSON.stringify({
                id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Tail title',
                status: 'streaming', createdAt: 1, updatedAt: 9, messages: [], summary: serverSummary,
            }), { status: 202, headers: { 'Content-Type': 'application/json' } });
        }) as typeof globalThis.fetch;

        const snapshots: QaapAgentConversationSummaryDTO[] = [];
        const host = {
            cardMenuUi: { closeCardMenu: () => undefined },
            conversations: {
                recordSnapshot: (s: QaapAgentConversationSummaryDTO) => snapshots.push(s),
                findSummaryById: () => undefined,
            },
            applyTaskStartedToProject: () => undefined,
            isWatchingOpenTranscript: () => false,
            renderList: () => undefined,
            transcriptLiveUi: { scheduleTranscriptConversationRefresh: () => undefined },
        } as unknown as MobileProjectsConversationActionsHost;
        const ui = new MobileProjectsConversationActionsUi(host);
        await ui.onContinueConversation({ id: 'p1' } as never, {
            id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Old title',
            status: 'failed', createdAt: 1, updatedAt: 2, messageCount: 199,
        } as QaapAgentConversationSummaryDTO);

        expect(calls).to.have.length(1);
        expect(calls[0].method).to.equal('POST');
        expect(calls[0].url).to.contain('/conv-1/messages?limit=30&compact=1&trim=1');
        expect(snapshots[snapshots.length - 1]).to.deep.equal(serverSummary);
    });

    it('onContinueConversation leaves the row idle again when the send fails', async () => {
        globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof globalThis.fetch;
        const store = new QaapThreadStore();
        const summary = {
            id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Title',
            status: 'idle', createdAt: 1, updatedAt: 2, messageCount: 4,
        } as QaapAgentConversationSummaryDTO;
        store.upsertSummary(summary);
        const seen: string[] = [];
        const host = {
            cardMenuUi: { closeCardMenu: () => undefined },
            conversations: {
                recordSnapshot: (s: QaapAgentConversationSummaryDTO) => seen.push(store.upsertSummary(s).next.status),
                findSummaryById: (id: string) => store.findSummaryById(id),
            },
            applyTaskStartedToProject: () => undefined,
            isWatchingOpenTranscript: () => false,
            renderList: () => undefined,
        } as unknown as MobileProjectsConversationActionsHost;
        await new MobileProjectsConversationActionsUi(host).onContinueConversation({ id: 'p1' } as never, summary);

        expect(seen).to.deep.equal(['streaming', 'idle']);
    });
});
