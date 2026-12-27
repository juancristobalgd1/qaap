// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { ConversationMessageDeltaEvent } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { QaapLiveFeedCursor } from '@theia/qaap-shared-core/lib/common/qaap-live-feed-cursor';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import type { MobileProjectsTranscriptLiveUiContext } from './mobile-projects-transcript-live-ui-context';
import { handleTranscriptSseMessageExtracted, resolveLiveSseMessageExtracted } from './mobile-projects-transcript-live-ui-render';

disableImportJSDOM();

/** While a reply streams, painting it caches it again: that must not look like a stale read of the transcript. */
describe('live transcript snapshot seq', () => {

    const ID = 'conv-1';

    function document(seq: number): QaapAgentConversationDTO {
        return {
            id: ID, cwd: '/repo', agentId: 'claude', title: 't', status: 'streaming', createdAt: 1, updatedAt: 1,
            epoch: 'boot', seq,
            messages: [{ id: 'a1', role: 'agent', content: '', createdAt: 2, traceEvents: [{ type: 'assistant_text', id: 'e0', status: 'streaming', content: '' }] }],
        };
    }

    /** The open transcript wired as in the app: the handler runs first, then the thread store, then (later) a paint. */
    function open(): {
        readonly fetches: () => number;
        frame(seq: number, base: number, text: string): void;
        complete(seq: number): void;
        paint(): void;
        show(conversation: QaapAgentConversationDTO): void;
        text(): string | undefined;
    } {
        const store = new QaapThreadStore();
        let fetches = 0;
        const host: { transcriptLastConv: QaapAgentConversationDTO | undefined } = { transcriptLastConv: undefined };
        const ctx = {
            host,
            pendingSseRenderConv: undefined as QaapAgentConversationDTO | undefined,
            isActiveTranscriptConversation: () => true,
            touchTranscriptTransportEvent: () => { },
            agUiLiveBridge: { onLiveMessage: () => { }, afterMessageUpdated: () => { } },
            resolveLiveSseMessage: (event: ConversationMessageDeltaEvent) => resolveLiveSseMessageExtracted(context, event),
            scheduleSseDeltaResync: () => { throw new Error('unexpected gap'); },
            ensureTranscriptLiveController: () => ({ markSseDeltaApplied: () => { } }),
            schedulePendingSseRender: () => { },
            applyTranscriptSseRender: (next: QaapAgentConversationDTO) => cache(next),
        };
        const context = ctx as unknown as MobileProjectsTranscriptLiveUiContext;
        const feed = new QaapLiveFeedCursor({
            send: () => true,
            applyResync: () => { },
            applyFrame: applied => {
                const event = applied as unknown as ConversationMessageDeltaEvent;
                handleTranscriptSseMessageExtracted(context, event);
                store.applyWireDelta(ID, event.messageId, event.delta, event.seq, event.prevSeq);
                host.transcriptLastConv = store.getDocument(ID) as QaapAgentConversationDTO;
            },
            fetchThread: async () => { fetches++; },
        });
        const cache = (conversation: QaapAgentConversationDTO): void => {
            store.setDocument(conversation);
            feed.noteDocument(ID, conversation.epoch, conversation.seq);
        };
        feed.seedFromSnapshot('boot', 10);
        feed.focus(ID);
        fetches = 0;
        cache(document(10));
        host.transcriptLastConv = document(10);
        feed.handleFrame({ type: 'focused', id: ID, seq: 10 });
        const patch = (seq: number, change: object): void => feed.handleFrame({
            type: 'message_delta', seq, conversationId: ID, cwd: '/repo', messageId: 'a1',
            delta: { kind: 'patch_trace_event', messageId: 'a1', eventId: 'e0', ...change },
        } as never);
        return {
            fetches: () => fetches,
            frame: (seq, base, text) => patch(seq, { contentAppend: text, contentBaseLength: base }),
            complete: seq => patch(seq, { status: 'completed' }),
            paint: () => {
                const next = ctx.pendingSseRenderConv;
                ctx.pendingSseRenderConv = undefined;
                if (next) {
                    cache(next);
                }
            },
            show: conversation => { host.transcriptLastConv = conversation; },
            text: () => {
                const event = store.getDocument(ID)?.messages[0].traceEvents?.[0];
                return event?.type === 'assistant_text' ? event.content : undefined;
            },
        };
    }

    it('reads nothing again however frames and paints interleave', () => {
        const live = open();
        let text = '';
        for (let index = 0; index < 60; index++) {
            const word = `w${index} `;
            live.frame(11 + index, text.length, word);
            text += word;
            if (index % 3 === 0) {
                live.paint();
            }
        }
        live.paint();
        expect(live.fetches()).to.equal(0);
        expect(live.text()).to.equal(text);
    });

    it('still reads again when the painted snapshot had missed frames', () => {
        const live = open();
        live.frame(11, 0, 'one ');
        live.paint();
        // A read that lost the race with the live frames replaces the open snapshot.
        live.show(document(9));
        live.complete(12);
        live.paint();
        expect(live.fetches()).to.equal(1);
    });
});
