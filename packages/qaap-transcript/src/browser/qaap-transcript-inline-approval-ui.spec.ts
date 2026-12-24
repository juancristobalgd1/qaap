// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    resetOptimisticallyResolvedApprovalsForTests,
    type QaapAgentApprovalRequestDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS,
    TRANSCRIPT_APPROVAL_CARD_ALLOW_CONVERSATION_CLASS,
    TRANSCRIPT_APPROVAL_CARD_ARGS_CLASS,
} from './qaap-transcript-approval-card-ui';
import {
    clearTranscriptPendingApprovalBar,
    mountTranscriptPendingApprovalBar,
    TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS,
} from './qaap-transcript-inline-approval-ui';
import {
    optimisticallyDismissTranscriptApprovalExtracted,
    restoreOptimisticallyDismissedTranscriptApprovalExtracted,
    syncTranscriptPendingApprovalExtracted,
} from './mobile-projects-transcript-live-ui-timeline';
import type { MobileProjectsTranscriptLiveUiContext } from './mobile-projects-transcript-live-ui-context';

describe('qaap-transcript-inline-approval-ui', () => {
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    const pending: QaapAgentApprovalRequestDTO = {
        id: 'conv-1:tool:tool-use-1',
        conversationId: 'conv-1',
        cwd: '/tmp/repo',
        agentId: 'qaiq',
        conversationTitle: 'Test task',
        kind: 'tool',
        toolName: 'Bash',
        toolUseId: 'tool-use-1',
        summary: 'Run npm test',
        createdAt: Date.now(),
    };

    it('names the thread that asks when its card is shown in the chat that opened it', () => {
        const mount = (openConversationId: string): HTMLElement => {
            const composerHost = document.createElement('div');
            composerHost.innerHTML = '<div class="theia-mobile-projects-sticky-composer-column"></div>';
            mountTranscriptPendingApprovalBar(composerHost, { ...pending, parentConversationId: 'chat', fromThread: true, allowConversation: true }, {
                onApprove: () => undefined, onReject: () => undefined, onApproveConversation: () => undefined, openConversationId,
            });
            return composerHost;
        };
        const inChat = mount('chat');
        expect(inChat.querySelector('.qaap-transcript-thread-approval-source')?.textContent).to.equal('Thread: Test task');
        expect(inChat.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ALLOW_CONVERSATION_CLASS}`)?.textContent).to.equal('Allow for this thread');
        expect(mount('conv-1').querySelector('.qaap-transcript-thread-approval-source')).to.equal(null);
    });

    it('mounts pending approval above the composer column', () => {
        const composerHost = document.createElement('div');
        composerHost.className = 'theia-mobile-projects-sticky-composer';
        composerHost.innerHTML = '<div class="theia-mobile-projects-sticky-composer-column"><div class="theia-mobile-projects-sticky-composer-inner"></div></div>';
        mountTranscriptPendingApprovalBar(composerHost, pending, {
            onApprove: () => undefined,
            onReject: () => undefined,
        });
        const column = composerHost.querySelector('.theia-mobile-projects-sticky-composer-column')!;
        expect(column.firstElementChild?.className).to.equal(TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS);
        expect(column.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS}`)?.textContent).to.equal('Allow');
    });

    describe('user MCP cards', () => {
        const mcpPending: QaapAgentApprovalRequestDTO = {
            ...pending,
            toolName: '[User MCP: FO] ask_fo',
            summary: '[User MCP: FO] ask_fo',
            detail: JSON.stringify({ q: '<img src=x onerror="window.__pwned=1">', note: '<script>window.__pwned=1</script>' }, undefined, 2),
            allowConversation: true,
        };
        const mount = (card: QaapAgentApprovalRequestDTO, onApproveConversation?: () => void): HTMLElement => {
            const composerHost = document.createElement('div');
            composerHost.innerHTML = '<div class="theia-mobile-projects-sticky-composer-column"></div>';
            mountTranscriptPendingApprovalBar(composerHost, card, {
                onApprove: () => undefined,
                onReject: () => undefined,
                onApproveConversation,
            });
            return composerHost;
        };

        it('paints the arguments as escaped text, never as markup', () => {
            const host = mount(mcpPending);
            const args = host.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ARGS_CLASS}`)!;
            expect(args.tagName).to.equal('PRE');
            expect(args.textContent).to.equal(mcpPending.detail);
            expect(host.querySelector('img'), 'no element created from the arguments').to.equal(null);
            expect(host.querySelector('script')).to.equal(null);
            expect(args.children).to.have.length(0);
            expect((window as unknown as { __pwned?: number }).__pwned).to.equal(undefined);
        });

        it('opens short arguments and folds long ones', () => {
            const short = mount({ ...mcpPending, detail: '{\n  "q": "hi"\n}' }).querySelector('details')!;
            expect(short.open).to.equal(true);
            const long = mount({ ...mcpPending, detail: JSON.stringify({ q: 'x'.repeat(2_000) }, undefined, 2) }).querySelector('details')!;
            expect(long.open).to.equal(false);
            expect(long.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ARGS_CLASS}`)!.textContent!.length).to.be.greaterThan(2_000);
        });

        it('offers "Allow for this conversation" and calls its handler', () => {
            let clicks = 0;
            const host = mount(mcpPending, () => { clicks++; });
            const button = host.querySelector<HTMLButtonElement>(`.${TRANSCRIPT_APPROVAL_CARD_ALLOW_CONVERSATION_CLASS}`)!;
            expect(button.textContent).to.equal('Allow for this conversation');
            button.click();
            expect(clicks).to.equal(1);
        });

        it('has no such button when the backend cannot remember the approval', () => {
            const host = mount({ ...mcpPending, allowConversation: undefined }, () => undefined);
            expect(host.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ALLOW_CONVERSATION_CLASS}`)).to.equal(null);
        });

        it('shows no arguments block for other tools: their detail stays in the summary', () => {
            const host = mount({ ...pending, detail: '{"command":"rm -rf x"}' });
            expect(host.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ARGS_CLASS}`)).to.equal(null);
        });
    });

    it('clearTranscriptPendingApprovalBar removes the host', () => {
        const composerHost = document.createElement('div');
        composerHost.innerHTML = '<div class="theia-mobile-projects-sticky-composer-column"></div>';
        mountTranscriptPendingApprovalBar(composerHost, pending, {
            onApprove: () => undefined,
            onReject: () => undefined,
        });
        clearTranscriptPendingApprovalBar(composerHost);
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.equal(null);
    });

    it('optimistically dismisses the approval bar immediately and restores it on rollback', () => {
        resetOptimisticallyResolvedApprovalsForTests();
        const composerHost = document.createElement('div');
        composerHost.innerHTML = '<div class="theia-mobile-projects-sticky-composer-column"></div>';
        const conv: QaapAgentConversationDTO = {
            id: 'conv-1',
            cwd: '/tmp/repo',
            agentId: 'qaiq',
            title: 'Test task',
            status: 'streaming',
            approvalPolicyId: 'request-approval',
            createdAt: 1,
            updatedAt: 1,
            messages: [],
        };
        const ctx = {
            host: {
                cachedAgentApprovals: [pending],
                transcriptComposerHost: composerHost,
                transcriptLastConv: conv,
            },
            lastInlineApprovalSyncKey: undefined as string | undefined,
            lastMountedApprovalId: undefined as string | undefined,
            resolveActiveTranscriptChatHost: () => undefined,
            buildTranscriptApprovalSyncKey: (_chat: HTMLElement | undefined, c: QaapAgentConversationDTO, pendingId: string | undefined) => `${c.id}|${pendingId ?? ''}`,
            reconcileTranscriptInlineToolApprovalCards: () => undefined,
            stopTranscriptApprovalRefresh: () => undefined,
            refreshTranscriptApprovals: async () => undefined,
            ensureTranscriptConversationRefresh: () => undefined,
            syncTranscriptPendingApproval: (c: QaapAgentConversationDTO) => syncTranscriptPendingApprovalExtracted(ctx, c),
        } as unknown as MobileProjectsTranscriptLiveUiContext;

        syncTranscriptPendingApprovalExtracted(ctx, conv);
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.not.equal(null);

        optimisticallyDismissTranscriptApprovalExtracted(ctx, pending);
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.equal(null);
        expect(ctx.host.cachedAgentApprovals).to.deep.equal([]);

        restoreOptimisticallyDismissedTranscriptApprovalExtracted(ctx, pending);
        expect(composerHost.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`)).to.not.equal(null);
        expect(ctx.host.cachedAgentApprovals.map(item => item.id)).to.deep.equal([pending.id]);
        resetOptimisticallyResolvedApprovalsForTests();
    });
});
