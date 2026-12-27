// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { toConversationSummary, type QaapAgentConversation, type QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { recordConversationPromptSuggestion } from './qaap-agent-conversation-store-prompt-suggestion';
import { findConversationIdForLeaderTaskExtracted } from './qaap-agent-conversation-store-timeline2';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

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

    /** 30 stored conversations of two turns each, only 3 of them in memory. */
    function coldStore(): { map: QaapTrackedConversationMap; ctx: ReturnType<typeof store>['ctx']; loaded: string[] } {
        const map = new QaapTrackedConversationMap();
        const disk = new Map<string, string>();
        const loaded: string[] = [];
        for (let i = 0; i < 30; i++) {
            const conv = conversation([user('u1', `first-${i}`), agent('a1'), user('u2', `last-${i}`), agent('a2')], { id: `c${i}` });
            disk.set(conv.id, JSON.stringify(conv));
            map.load(conv.id, conv, 'hash');
        }
        map.attachColdStorage({
            maxHotEntries: 3,
            loadRow: id => {
                loaded.push(id);
                return JSON.parse(disk.get(id)!);
            },
        });
        const ctx = { conversations: map, taskToConversation: new Map(), fire: () => { }, persist: async () => { } } as unknown as ReturnType<typeof store>['ctx'];
        return { map, ctx, loaded };
    }

    it('reads no stored conversation but the one the turn belongs to', () => {
        const { map, ctx, loaded } = coldStore();
        expect(map.hotKeys()).to.deep.equal(['c27', 'c28', 'c29']);
        expect(recordConversationPromptSuggestion(ctx, { taskId: 'last-29', text: 'next' })?.id).to.equal('c29');
        expect(recordConversationPromptSuggestion(ctx, { taskId: 'first-29', text: 'next' }), 'not the latest turn').to.equal(undefined);
        expect(recordConversationPromptSuggestion(ctx, { taskId: 'unknown', text: 'next' })).to.equal(undefined);
        expect(loaded).to.deep.equal([]);
        expect(recordConversationPromptSuggestion(ctx, { taskId: 'last-4', text: 'next' })?.id).to.equal('c4');
        expect(loaded).to.deep.equal(['c4']);
    });

    it('finds the conversation of a leader task without reading stored conversations, also after it changed', () => {
        const { map, ctx, loaded } = coldStore();
        const find = (taskId: string) => findConversationIdForLeaderTaskExtracted(ctx as QaapAgentConversationStoreContext, taskId);
        expect(find('first-2')).to.equal('c2');
        expect(find('last-2')).to.equal('c2');
        expect(find('nobody')).to.equal(undefined);
        expect(loaded).to.deep.equal([]);
        // Loaded, given another turn, written and evicted again: what is remembered follows.
        const conv = map.get('c2')!;
        map.set('c2', { ...conv, messages: [...conv.messages, user('u3', 'third-2')] });
        expect(find('third-2')).to.equal('c2');
        map.forgetRead('c2');
        map.acknowledge(map.pendingWrites());
        ['c10', 'c11', 'c12', 'c13'].forEach(id => map.getReadOnly(id));
        expect(map.hotKeys()).to.not.include('c2');
        loaded.length = 0;
        expect(find('third-2')).to.equal('c2');
        map.delete('c2');
        expect(find('third-2')).to.equal(undefined);
        expect(loaded).to.deep.equal([]);
    });
});
