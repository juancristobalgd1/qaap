// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentMessageWireDelta } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import type { ConversationMessageDeltaEvent } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsTranscriptLiveUi, type MobileProjectsTranscriptLiveHost } from './mobile-projects-transcript-live-ui';

disableImportJSDOM();

/** Every live frame reaches the open transcript through the SSE handler and through the thread store: it paints once. */
describe('open transcript: one paint per flush while a reply streams', () => {

    useSuiteJSDOM();

    const ID = 'conv-live';
    const disposers: Array<() => void> = [];

    afterEach(() => {
        disposers.splice(0).forEach(dispose => dispose());
        // Back to jsdom's own values: other suites run in the same document.
        delete (document as unknown as { visibilityState?: string }).visibilityState;
        delete (document as unknown as { hidden?: boolean }).hidden;
    });

    function document0(messages: QaapAgentMessageDTO[]): QaapAgentConversationDTO {
        return { id: ID, cwd: '/repo', agentId: 'claude', title: 't', status: 'streaming', createdAt: 1, updatedAt: 1, seq: 10, messages } as QaapAgentConversationDTO;
    }

    interface Live {
        readonly paints: string[];
        readonly host: MobileProjectsTranscriptLiveHost;
        readonly store: QaapThreadStore;
        readonly resyncs: () => number;
        delta(delta: Exclude<QaapAgentMessageWireDelta, { readonly kind: 'noop' }>): void;
        append(text: string): void;
        flush(): void;
        painted(): string;
    }

    const messageIdOf = (delta: QaapAgentMessageWireDelta): string =>
        'messageId' in delta ? delta.messageId : 'message' in delta ? delta.message.id : '';

    /** jsdom starts as a page nobody looks at; the coalesced paint only runs on a visible one. */
    function showPage(state: 'visible' | 'hidden'): void {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' });
        document.dispatchEvent(new window.Event('visibilitychange'));
    }

    beforeEach(() => showPage('visible'));

    function open(): Live {
        const chatHost = document.createElement('div');
        document.body.append(chatHost);
        const store = new QaapThreadStore();
        const paints: string[] = [];
        const textOf = (conversation: QaapAgentConversationDTO | undefined): string =>
            (conversation?.messages ?? []).filter(message => message.role === 'agent').map(message => message.content).join('|');
        const initial = document0([
            { id: 'u1', role: 'user', content: 'go', createdAt: 1 },
            { id: 'a1', role: 'agent', content: 'Start.', createdAt: 2 },
        ]);
        const host = {
            transcriptOpenSummaryId: ID,
            transcriptOpenSummary: undefined,
            transcriptLastConv: initial,
            transcriptLastFingerprint: undefined,
            transcriptLastStatus: 'streaming',
            transcriptConversationCache: new Map(),
            transcriptSheet: chatHost,
            transcriptChatHost: chatHost,
            cachedAgentApprovals: [],
            conversations: { threadStore: store, findSummaryById: () => undefined, recordSubmitLatencyMark: () => undefined, cacheDocument: (next: QaapAgentConversationDTO) => store.setDocument(next) },
            projectsService: {},
            transcriptUi: {},
            transcriptMessagesUi: {
                renderTranscriptMessages: (_host: HTMLElement, conversation: QaapAgentConversationDTO) => { paints.push(textOf(conversation)); },
                resolveTranscriptMessageHost: () => chatHost,
                settleVisuallySettledAgentTranscript: () => undefined,
            },
            transcriptStickyComposerUi: { refreshTranscriptComposerActivityIfNeeded: () => undefined, refreshComposerActivityStack: () => undefined },
            transcriptHeaderUi: { refreshTranscriptExecutionChrome: () => undefined },
            executionSurfaceTabsUi: {},
            conversationsForProject: () => [],
        } as unknown as MobileProjectsTranscriptLiveHost;
        store.setDocument(initial);
        const liveUi = new MobileProjectsTranscriptLiveUi(host);
        let resyncs = 0;
        const internals = liveUi as unknown as {
            bindOpenTranscriptThreadStore(id: string): void;
            flushPendingSseRender(): void;
            scheduleSseDeltaResync(): void;
            sseRenderRafId: number;
            sseRenderTimer: number | undefined;
            threadStoreSummaryDispose: { dispose(): void };
            pauseTranscriptBackgroundRenders(): void;
        };
        internals.scheduleSseDeltaResync = () => { resyncs++; };
        internals.bindOpenTranscriptThreadStore(ID);
        paints.length = 0;
        disposers.push(() => {
            internals.threadStoreSummaryDispose.dispose();
            internals.pauseTranscriptBackgroundRenders();
            chatHost.remove();
        });
        let seq = 10;
        let length = 'Start.'.length;
        const live: Live = {
            paints, host, store,
            resyncs: () => resyncs,
            delta: delta => {
                const event = {
                    type: 'message_delta', conversationId: ID, cwd: '/repo', messageId: messageIdOf(delta), delta, seq: ++seq, prevSeq: seq - 1,
                } as ConversationMessageDeltaEvent;
                // Same order as `dispatchLiveMessageDelta`.
                liveUi.handleTranscriptSseMessage(event);
                store.applyWireDelta(ID, messageIdOf(delta), delta, event.seq, event.prevSeq);
            },
            append: text => {
                live.delta({ kind: 'append_content', messageId: 'a1', text, baseLength: length });
                length += text.length;
            },
            flush: () => {
                if (internals.sseRenderRafId || internals.sseRenderTimer !== undefined) {
                    internals.flushPendingSseRender();
                }
            },
            painted: () => textOf(host.transcriptLastConv),
        };
        return live;
    }

    it('paints a burst of tokens once, with all of its text', () => {
        const live = open();
        let expected = 'Start.';
        for (let index = 0; index < 50; index++) {
            live.append(` w${index}`);
            expected += ` w${index}`;
        }
        expect(live.paints).to.have.length(0);
        live.flush();
        expect(live.paints).to.deep.equal([expected]);
        expect(live.painted()).to.equal(expected);
        expect(live.store.getDocument(ID)?.messages.at(-1)?.content).to.equal(expected);
        expect(live.resyncs()).to.equal(0);
    });

    it('loses nothing and never asks for a resync however frames, new messages and paints interleave', () => {
        const live = open();
        let expected = 'Start.';
        for (let index = 0; index < 200; index++) {
            live.append(` w${index}`);
            expected += ` w${index}`;
            if ((index * 7) % 5 === 0) {
                live.flush();
                expect(live.painted()).to.equal(expected);
            }
        }
        live.delta({ kind: 'message_start', message: { id: 'a2', role: 'agent', content: 'Next.', createdAt: 3 } });
        live.delta({ kind: 'append_content', messageId: 'a2', text: ' more', baseLength: 5 });
        live.flush();
        expect(live.painted()).to.equal(`${expected}|Next. more`);
        expect(live.resyncs()).to.equal(0);
    });

    it('keeps every token when the page is hidden with a paint pending, and when it comes back', () => {
        const live = open();
        live.append(' one');
        live.append(' two');
        showPage('hidden');
        live.append(' three');
        live.append(' four');
        showPage('visible');
        live.append(' five');
        live.flush();
        expect(live.painted()).to.equal('Start. one two three four five');
        expect(live.store.getDocument(ID)?.messages.at(-1)?.content).to.equal('Start. one two three four five');
        expect(live.resyncs()).to.equal(0);
    });

    it('still paints at once a document no queued frame will paint', () => {
        const live = open();
        const read = document0([{ id: 'u1', role: 'user', content: 'go', createdAt: 1 }, { id: 'a1', role: 'agent', content: 'Read again.', createdAt: 2 }]);
        live.store.setDocument(read);
        expect(live.paints).to.deep.equal(['Read again.']);
    });

    it('paints the end of the turn at once, without waiting for the queued frame', () => {
        const live = open();
        live.append(' tail');
        const settled = { ...live.store.getDocument(ID)!, status: 'idle' as const };
        live.store.setDocument(settled);
        expect(live.paints).to.deep.equal(['Start. tail']);
        expect(live.host.transcriptLastConv?.status).to.equal('idle');
    });
});
