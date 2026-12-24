// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isToldInAnotherConversation } from './qaap-turn-settle-notify-contribution';
disableJSDOM();

describe('isToldInAnotherConversation (finished-turn notification)', () => {

    const make = (id: string, extra: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO =>
        ({ id, title: id, cwd: '/w', agentId: 'codex', status: 'idle', createdAt: 0, updatedAt: 100, lastAgentActivityAt: 100, messageCount: 2, ...extra }) as QaapAgentConversationSummaryDTO;
    const thread = make('thread', { openedFromId: 'chat', openedBy: { conversationId: 'chat' } });

    const waiting = { ...thread, openedBy: { conversationId: 'chat', awaitingReport: true } };

    it('leaves the end of a thread to its chat once it was told, or while it works and is told next', () => {
        expect(isToldInAnotherConversation(thread, [thread, make('chat')], true)).to.equal(true);
        expect(isToldInAnotherConversation(waiting, [waiting, make('chat', { status: 'streaming' })], true)).to.equal(true);
    });

    it('lets the thread speak when its chat keeps waiting, or is on another computer, archived or gone', () => {
        expect(isToldInAnotherConversation(waiting, [waiting, make('chat')], true)).to.equal(false);
        expect(isToldInAnotherConversation(waiting, [waiting, make('chat', { status: 'streaming', handoff: { state: 'cloud' } as never })], true)).to.equal(false);
        expect(isToldInAnotherConversation(thread, [thread, make('chat', { archived: true })], true)).to.equal(false);
        expect(isToldInAnotherConversation(thread, [thread], true)).to.equal(false);
    });

    it('lets the thread speak when the user went on in it by themselves, whatever its chat does', () => {
        expect(isToldInAnotherConversation(thread, [thread, make('chat', { status: 'streaming' })], false)).to.equal(false);
    });

    it('announces a subagent or a part of a plan only when its task is not told, and always an ordinary task', () => {
        const helper = make('helper', { parentConversationId: 'chat' });
        expect(isToldInAnotherConversation(helper, [helper, make('chat')], false)).to.equal(true);
        expect(isToldInAnotherConversation(helper, [helper], false)).to.equal(false);
        for (const end of [{ lastTurnBlocked: true }, { lastTurnCancelled: true }, { status: 'failed' }] as const) {
            expect(isToldInAnotherConversation(helper, [helper, make('chat', end)], false), JSON.stringify(end)).to.equal(false);
        }
        expect(isToldInAnotherConversation(make('task'), [make('task'), make('chat', { status: 'streaming' })], false)).to.equal(false);
    });
});
