// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentConversationSummaryDTO } from '../common/qaap-agent-conversation-client';
import type { MobileProjectsConversations } from './mobile-projects-conversations';
import type { MobileProjectsConversationsContext } from './mobile-projects-conversations-context';

describe('MobileProjectsConversations live summary refresh', () => {
    let disableJSDOM: (() => void) | undefined;
    let conversationsCtor: typeof MobileProjectsConversations;
    let streaming: typeof import('./mobile-projects-conversations-streaming');

    before(() => {
        disableJSDOM = enableJSDOM();
        conversationsCtor = require('./mobile-projects-conversations').MobileProjectsConversations;
        streaming = require('./mobile-projects-conversations-streaming');
    });

    after(() => disableJSDOM?.());

    const summary: QaapAgentConversationSummaryDTO = {
        id: 'live-1',
        cwd: '/workspace/project',
        agentId: 'qaiq',
        title: 'Live',
        status: 'streaming',
        createdAt: 1,
        updatedAt: 1,
        messageCount: 1,
        lastMessageRole: 'user',
    };

    it('updates the row preview from a live message (excerpt helper is in scope)', () => {
        const conversations = new conversationsCtor();
        conversations.recordSnapshot(summary);

        streaming.refreshSummaryFromLiveMessageExtracted(conversations as MobileProjectsConversationsContext, {
            type: 'message',
            conversationId: summary.id,
            cwd: summary.cwd,
            message: { id: 'm1', role: 'agent', content: '  hello   world  ', createdAt: 5 },
        });

        const updated = conversations.findSummaryById(summary.id);
        expect(updated?.lastMessagePreview).to.equal('hello world');
        expect(updated?.messageCount).to.equal(2);
    });

    it('keeps the server updatedAt while a turn streams, so the server idle update closes the row', () => {
        const conversations = new conversationsCtor();
        const started: QaapAgentConversationSummaryDTO = { ...summary, updatedAt: Date.now() - 5000 };
        conversations.recordSnapshot(started);

        for (let seq = 1; seq <= 3; seq++) {
            conversations.refreshSummaryFromLiveDelta({
                type: 'message_delta',
                conversationId: summary.id,
                cwd: summary.cwd,
                messageId: 'agent-1',
                delta: { kind: 'append_content', messageId: 'agent-1', text: `chunk ${seq} ` },
                seq,
                prevSeq: seq - 1,
            });
        }
        const streaming = conversations.findSummaryById(summary.id);
        expect(streaming?.status).to.equal('streaming');
        expect(streaming?.updatedAt).to.equal(started.updatedAt);

        // The server's own idle write: its clock is behind the browser's, but not behind the row it closes.
        const idle: QaapAgentConversationSummaryDTO = {
            ...started,
            status: 'idle',
            updatedAt: Date.now() - 2000,
            messageCount: 2,
            lastMessageRole: 'agent',
        };
        conversations.recordSnapshot(idle);
        expect(conversations.findSummaryById(summary.id)?.status).to.equal('idle');
    });

    it('reads JSON through the file service (bufferToString helper is in scope)', async () => {
        const conversations = new conversationsCtor();
        (conversations as unknown as { fileService: unknown }).fileService = {
            readFile: async () => ({ value: { toString: () => '{"ok":true}' } }),
        };
        const URI = require('@theia/core/lib/common/uri').default;
        const result = await conversations.readJson<{ ok: boolean }>(new URI('file:///tmp/session.json'));
        expect(result).to.deep.equal({ ok: true });
    });

    it('backs off SSE reconnects exponentially with jitter and caps repeated failures', () => {
        const delays: number[] = [];
        const callbacks: Array<() => void> = [];
        const originalSetTimeout = window.setTimeout;
        const originalRandom = Math.random;
        window.setTimeout = ((handler: TimerHandler, delay?: number): number => {
            delays.push(delay ?? 0);
            if (typeof handler === 'function') {
                callbacks.push(handler as () => void);
            }
            return callbacks.length;
        }) as typeof window.setTimeout;
        Math.random = () => 0;
        const context = {
            transport: 'sse',
            snapshotState: 'ready',
            sseReconnectAttempt: 0,
            sseReconnectHandle: undefined,
            closeSse: () => undefined,
            emitConversationChange: () => undefined,
            openSseStream: () => undefined,
            primeFromAll: async () => undefined,
            lastPrimeFromAllAt: 1,
        } as unknown as MobileProjectsConversationsContext;
        try {
            for (let attempt = 0; attempt < 7; attempt++) {
                streaming.scheduleSseReconnectExtracted(context);
                callbacks.pop()?.();
            }
            expect(delays).to.deep.equal([800, 1_600, 3_200, 6_400, 12_800, 24_000, 24_000]);
            expect(context.sseReconnectAttempt).to.equal(7);
            expect(context.snapshotState).to.equal('reconnecting');
            expect(context.lastPrimeFromAllAt).to.equal(0);
        } finally {
            window.setTimeout = originalSetTimeout;
            Math.random = originalRandom;
        }
    });
});

describe('MobileProjectsConversations WebSocket reconnect backoff', () => {
    let disableJSDOM: (() => void) | undefined;
    let conversations: typeof import('./mobile-projects-conversations');

    before(() => {
        disableJSDOM = enableJSDOM();
        conversations = require('./mobile-projects-conversations');
    });

    after(() => disableJSDOM?.());

    it('retries fast at first, then slows to minutes once the socket keeps failing (SSE carries the feed meanwhile)', () => {
        const { resolveWebSocketReconnectMaxDelayMs, WS_RECONNECT_FAST_ATTEMPTS, WS_RECONNECT_MAX_MS, WS_RECONNECT_SLOW_MAX_MS } = conversations;
        expect(resolveWebSocketReconnectMaxDelayMs(0)).to.equal(WS_RECONNECT_MAX_MS);
        expect(resolveWebSocketReconnectMaxDelayMs(WS_RECONNECT_FAST_ATTEMPTS - 1)).to.equal(WS_RECONNECT_MAX_MS);
        expect(resolveWebSocketReconnectMaxDelayMs(WS_RECONNECT_FAST_ATTEMPTS)).to.equal(WS_RECONNECT_SLOW_MAX_MS);
        expect(WS_RECONNECT_SLOW_MAX_MS).to.be.greaterThan(WS_RECONNECT_MAX_MS);
    });
});
