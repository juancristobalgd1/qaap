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

    it('leaves the end of a thread to its chat while that one answers, or once it has', () => {
        expect(isToldInAnotherConversation(thread, [thread, make('chat', { status: 'streaming', lastAgentActivityAt: 50 })])).to.equal(true);
        expect(isToldInAnotherConversation(thread, [thread, make('chat', { lastAgentActivityAt: 108 })])).to.equal(true);
    });

    it('lets the thread speak when its chat was not told: it waits for the user, or is archived or gone', () => {
        expect(isToldInAnotherConversation(thread, [thread, make('chat', { lastAgentActivityAt: 50 })])).to.equal(false);
        expect(isToldInAnotherConversation(thread, [thread, make('chat', { status: 'streaming', archived: true })])).to.equal(false);
        expect(isToldInAnotherConversation(thread, [thread])).to.equal(false);
    });

    it('never announces a subagent or a part of a plan on its own, and always an ordinary task', () => {
        const helper = make('helper', { parentConversationId: 'chat' });
        expect(isToldInAnotherConversation(helper, [helper, make('chat', { lastAgentActivityAt: 0 })])).to.equal(true);
        expect(isToldInAnotherConversation(helper, [helper])).to.equal(false);
        expect(isToldInAnotherConversation(make('task'), [make('task'), make('chat', { status: 'streaming' })])).to.equal(false);
    });
});
