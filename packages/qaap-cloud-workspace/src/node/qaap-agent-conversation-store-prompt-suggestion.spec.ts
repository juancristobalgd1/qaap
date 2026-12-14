// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { toConversationSummary, type QaapAgentConversation, type QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import { recordConversationPromptSuggestion } from './qaap-agent-conversation-store-prompt-suggestion';

describe('recordConversationPromptSuggestion', () => {

    const conversation = (messages: QaapAgentConversation['messages'], extra: Partial<QaapAgentConversation> = {}): QaapAgentConversation => ({
        id: 'c1',
        cwd: '/repo',
        agentId: 'claude',
        title: 'Task',
        status: 'settled',
        createdAt: 1,
        updatedAt: 2,
        messages,
        ...extra,
    });

    function store(conv: QaapAgentConversation): {
        ctx: Parameters<typeof recordConversationPromptSuggestion>[0];
        events: QaapAgentConversationEvent[];
        persisted: () => number;
        get: () => QaapAgentConversation | undefined;
    } {
        const conversations = new Map([[conv.id, conv]]);
        const events: QaapAgentConversationEvent[] = [];
        let persists = 0;
        const ctx = {
            conversations,
            fire: (event: QaapAgentConversationEvent) => { events.push(event); },
            persist: async () => { persists++; },
        } as unknown as Parameters<typeof recordConversationPromptSuggestion>[0];
        return { ctx, events, persisted: () => persists, get: () => conversations.get(conv.id) };
    }

    const user = (id: string, taskId?: string): QaapAgentConversation['messages'][number] => ({ id, role: 'user', content: 'do it', createdAt: 1, ...(taskId ? { taskId } : {}) });
    const agent = (id: string): QaapAgentConversation['messages'][number] => ({ id, role: 'agent', content: 'done', createdAt: 2 });

    it('stores it on the conversation whose latest turn ran the task, without touching updatedAt', () => {
        const s = store(conversation([user('u1', 't1'), agent('a1')]));
        recordConversationPromptSuggestion(s.ctx, { taskId: 't1', text: 'run the tests' });
        expect(s.get()?.promptSuggestion).to.deep.equal({ text: 'run the tests', taskId: 't1' });
        expect(s.get()?.updatedAt).to.equal(2);
        expect(s.persisted()).to.equal(1);
        const event = s.events[0];
        expect(event.type).to.equal('updated');
        expect(event.type === 'updated' && event.conversation.promptSuggestion).to.deep.equal({ text: 'run the tests', taskId: 't1' });
    });

    it('drops a suggestion for a turn that is no longer the latest', () => {
        const s = store(conversation([user('u1', 't1'), agent('a1'), user('u2', 't2')]));
        expect(recordConversationPromptSuggestion(s.ctx, { taskId: 't1', text: 'run the tests' })).to.equal(undefined);
        expect(s.get()?.promptSuggestion).to.equal(undefined);
        expect(s.events).to.have.length(0);
    });

    it('never stores one on a delegated child', () => {
        const s = store(conversation([user('u1', 't1'), agent('a1')], { delegation: {} as QaapAgentConversation['delegation'] }));
        expect(recordConversationPromptSuggestion(s.ctx, { taskId: 't1', text: 'run the tests' })).to.equal(undefined);
    });

    it('stops offering it in the summary once a new message is sent', () => {
        const s = store(conversation([user('u1', 't1'), agent('a1')]));
        const stored = recordConversationPromptSuggestion(s.ctx, { taskId: 't1', text: 'run the tests' })!;
        const next: QaapAgentConversation = { ...stored, status: 'streaming', messages: [...stored.messages, user('u2', 't2')] };
        expect(toConversationSummary(next).promptSuggestion).to.equal(undefined);
        expect(toConversationSummary({ ...next, status: 'settled' }).promptSuggestion).to.equal(undefined);
    });
});
