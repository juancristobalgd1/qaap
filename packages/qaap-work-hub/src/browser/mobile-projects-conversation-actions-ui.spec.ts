// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import { SingleTextInputDialog } from '@theia/core/lib/browser/dialogs';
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

/**
 * Optimistic edits keep the store's `updatedAt`, so the server's later idle (or a rollback) is never
 * dropped as older. Only turn stops use the client clock.
 */
describe('mobile-projects-conversation-actions-ui optimistic clock', () => {
    let savedFetch: typeof globalThis.fetch;
    let savedNow: typeof Date.now;
    let savedOpen: typeof SingleTextInputDialog.prototype.open;

    beforeEach(() => {
        savedFetch = globalThis.fetch;
        savedNow = Date.now;
        savedOpen = SingleTextInputDialog.prototype.open;
    });

    afterEach(() => {
        globalThis.fetch = savedFetch;
        Date.now = savedNow;
        SingleTextInputDialog.prototype.open = savedOpen;
    });

    /** Every PATCH/POST answers with the same server conversation; `status` and `updatedAt` are the server's view. */
    function respondWith(status: number, body: Record<string, unknown>): void {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Old', status: 'streaming',
            createdAt: 1, updatedAt: 1000, messageCount: 4, messages: [], ...body,
        }), { status, headers: { 'Content-Type': 'application/json' } })) as typeof globalThis.fetch;
    }

    function streamingSummary(overrides: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO {
        return {
            id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Old',
            status: 'streaming', createdAt: 1, updatedAt: 1000, messageCount: 4,
            ...overrides,
        } as QaapAgentConversationSummaryDTO;
    }

    function createUi(store: QaapThreadStore, errors: string[] = []): MobileProjectsConversationActionsUi {
        const host = {
            cardMenuUi: { closeCardMenu: () => undefined },
            conversations: {
                recordSnapshot: (s: QaapAgentConversationSummaryDTO) => store.upsertSummary(s),
                findSummaryById: (id: string) => store.findSummaryById(id),
            },
            messageService: { error: (text: string) => errors.push(text) },
            renderList: () => undefined,
            isWatchingOpenTranscript: () => false,
            applyTaskStartedToProject: () => undefined,
            syncOpenTranscriptApprovalPolicy: () => undefined,
            transcriptLiveUi: { applyOptimisticConversationCancel: () => undefined },
            transcriptComposerSendRefresh: () => undefined,
        } as unknown as MobileProjectsConversationActionsHost;
        return new MobileProjectsConversationActionsUi(host);
    }

    /** The server's idle answer for the same turn, stamped one millisecond after the streaming row. */
    function serverIdle(): QaapAgentConversationSummaryDTO {
        return streamingSummary({ status: 'idle', updatedAt: 1001, messageCount: 5 });
    }

    it('rename during streaming with a clock 5 minutes ahead still lets the server idle close the turn', async () => {
        const store = new QaapThreadStore();
        const summary = streamingSummary();
        store.upsertSummary(summary);
        respondWith(200, { status: 'streaming', title: 'New' });
        SingleTextInputDialog.prototype.open = async () => 'New';
        Date.now = () => 1000 + 5 * 60_000;

        await createUi(store).onRenameConversation({ id: 'p1' } as never, summary);
        store.upsertSummary({ ...serverIdle(), title: 'New' });

        expect(store.findSummaryById('conv-1')).to.deep.include({ status: 'idle', title: 'New' });
    });

    it('rename that fails restores the previous title', async () => {
        const store = new QaapThreadStore();
        const summary = streamingSummary({ status: 'idle', updatedAt: 1000 });
        store.upsertSummary(summary);
        respondWith(500, {});
        SingleTextInputDialog.prototype.open = async () => 'Broken';
        Date.now = () => 1000 + 5 * 60_000;
        const errors: string[] = [];

        await createUi(store, errors).onRenameConversation({ id: 'p1' } as never, summary);

        expect(errors).to.have.length(1);
        expect(store.findSummaryById('conv-1')?.title).to.equal('Old');
    });

    it('priority that fails restores the previous value', async () => {
        const store = new QaapThreadStore();
        const summary = streamingSummary({ status: 'idle', updatedAt: 1000 });
        store.upsertSummary(summary);
        respondWith(500, {});
        Date.now = () => 1000 + 5 * 60_000;

        await createUi(store, []).onSetConversationPriority(summary, true);

        expect(store.findSummaryById('conv-1')?.priority).to.be.undefined;
    });

    it('pausing a streaming turn settles it, and a late streaming answer does not reactivate it', async () => {
        const store = new QaapThreadStore();
        const summary = streamingSummary();
        store.upsertSummary(summary);
        respondWith(200, { status: 'idle', updatedAt: 1000, paused: true });
        Date.now = () => 2000;

        await createUi(store).onSetConversationPaused({ id: 'p1' } as never, summary, true);
        store.upsertSummary(streamingSummary({ updatedAt: 1500, messageCount: 4 }));

        expect(store.findSummaryById('conv-1')?.status).to.equal('idle');
    });
});
