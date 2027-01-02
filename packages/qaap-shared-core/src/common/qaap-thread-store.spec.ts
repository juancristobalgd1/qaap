// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    computeSummaryChangedFields,
    isPreviewOnlySummaryChange,
    streamingSortOrderMayChange,
} from './qaap-conversation-change';
import { conversationToSummary, type QaapAgentConversationDTO, type QaapAgentConversationSummaryDTO } from './qaap-agent-conversation-client';
import { QaapThreadStore, sortConversationSummaries } from './qaap-thread-store';

function summary(overrides: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO {
    return {
        id: 'conv-1',
        cwd: '/workspace/demo',
        agentId: 'qaiq',
        title: 'Demo',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        messageCount: 1,
        ...overrides,
    };
}

describe('qaap-conversation-change', () => {
    it('computeSummaryChangedFields detects preview-only deltas', () => {
        const previous = summary({ lastMessagePreview: 'hello', turnProgressCurrent: 1 });
        const next = summary({ lastMessagePreview: 'hello world', turnProgressCurrent: 2, updatedAt: 2 });
        const fields = computeSummaryChangedFields(previous, next);
        expect(fields).to.include.members(['lastMessagePreview', 'turnProgress', 'updatedAt']);
        expect(isPreviewOnlySummaryChange(fields)).to.equal(true);
    });

    it('streamingSortOrderMayChange is true when status flips', () => {
        expect(streamingSortOrderMayChange(summary({ status: 'idle' }), summary({ status: 'streaming' }))).to.equal(true);
        expect(streamingSortOrderMayChange(
            summary({ lastMessagePreview: 'a' }),
            summary({ lastMessagePreview: 'b' }),
        )).to.equal(false);
    });
});

describe('qaap-thread-store', () => {
    it('sortConversationSummaries keeps streaming threads above idle', () => {
        const sorted = sortConversationSummaries([
            summary({ id: 'idle', status: 'idle', updatedAt: 10 }),
            summary({ id: 'live', status: 'streaming', updatedAt: 1 }),
        ]);
        expect(sorted.map(entry => entry.id)).to.deep.equal(['live', 'idle']);
    });

    it('indexes clone-root cwds by repository identity and keeps the index in step with the cwd set', () => {
        const store = new QaapThreadStore();
        const perUser = '/workspace/repos/users/me/acme/web';
        const legacy = '/workspace/repos/acme/web';
        store.upsertSummary(summary({ id: 'a', cwd: perUser }));
        store.upsertSummary(summary({ id: 'other', cwd: '/workspace/repos/users/me/acme/web/apps/web' }));
        expect(store.listCwdsForCloneIdentity('github:acme/web')).to.deep.equal([perUser]);

        store.upsertSummary(summary({ id: 'b', cwd: legacy }));
        expect([...store.listCwdsForCloneIdentity('github:acme/web')].sort()).to.deep.equal([legacy, perUser]);

        store.removeSummary('b', legacy);
        expect(store.listCwdsForCloneIdentity('github:acme/web')).to.deep.equal([perUser]);

        store.applySummarySnapshot([]);
        expect(store.listCwdsForCloneIdentity('github:acme/web')).to.deep.equal([]);
    });

    it('applyWireDelta patches a cached document message', () => {
        const store = new QaapThreadStore();
        store.setDocument({
            id: 'conv-1',
            cwd: '/workspace/demo',
            agentId: 'qaiq',
            title: 'Demo',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 1,
            messages: [{
                id: 'agent-1',
                role: 'agent',
                content: '',
                createdAt: 1,
                traceEvents: [{
                    type: 'assistant_text',
                    id: 'text-1',
                    content: 'hi',
                    status: 'streaming',
                }],
            }],
        });
        const next = store.applyWireDelta('conv-1', 'agent-1', {
            kind: 'patch_trace_event',
            messageId: 'agent-1',
            eventId: 'text-1',
            contentAppend: '!',
            status: 'streaming',
        });
        expect(next?.messages[0].traceEvents?.[0]).to.deep.equal({
            type: 'assistant_text',
            id: 'text-1',
            content: 'hi!',
            status: 'streaming',
        });
    });

    it('keeps the server time on wire deltas, so the final idle closes the turn', () => {
        const store = new QaapThreadStore();
        const document: QaapAgentConversationDTO = {
            id: 'conv-1',
            cwd: '/workspace/demo',
            agentId: 'qaiq',
            title: 'Demo',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 1000,
            messages: [{
                id: 'agent-1',
                role: 'agent',
                content: '',
                createdAt: 1,
                traceEvents: [{ type: 'assistant_text', id: 'text-1', content: 'hi', status: 'streaming' }],
            }],
        };
        store.upsertSummary(conversationToSummary(document));
        store.setDocument(document);
        const patched = store.applyWireDelta('conv-1', 'agent-1', {
            kind: 'patch_trace_event',
            messageId: 'agent-1',
            eventId: 'text-1',
            contentAppend: '!',
            status: 'completed',
        })!;
        expect(patched.updatedAt).to.equal(1000);
        // The open transcript records the finished-looking turn before the server's own update arrives.
        store.upsertSummary({ ...conversationToSummary(patched), status: 'settled' });
        store.upsertSummary({ ...conversationToSummary(document), status: 'idle', updatedAt: 1001 });

        expect(store.findSummaryById('conv-1')?.status).to.equal('idle');
        expect(store.getDocument('conv-1')?.status).to.equal('idle');
    });

    it('notifies thread subscribers when a cached document changes', () => {
        const store = new QaapThreadStore();
        const seen: string[] = [];
        const disposable = store.subscribe<QaapAgentConversationDTO | undefined>(
            document => {
                seen.push((document?.messages ?? []).map(message => message.content).join('|'));
            },
            snapshot => snapshot.document,
            'conv-1',
        );
        store.setDocument({
            id: 'conv-1',
            cwd: '/workspace/demo',
            agentId: 'qaiq',
            title: 'Demo',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 1,
            messages: [{
                id: 'agent-1',
                role: 'agent',
                content: 'hello',
                createdAt: 1,
            }],
        });
        store.appendLiveMessage('conv-1', {
            id: 'agent-2',
            role: 'agent',
            content: 'world',
            createdAt: 2,
        });
        disposable.dispose();
        expect(seen).to.deep.equal(['', 'hello', 'hello|world']);
        expect(store.getDocument('conv-1')?.messages.map(message => message.content)).to.deep.equal(['hello', 'world']);
    });

    it('replaces an existing cached message when the same id arrives again', () => {
        const store = new QaapThreadStore();
        store.setDocument({
            id: 'conv-1',
            cwd: '/workspace/demo',
            agentId: 'qaiq',
            title: 'Demo',
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
            messages: [{
                id: 'agent-1',
                role: 'agent',
                content: 'Done.\n[QAAP record: /]',
                createdAt: 1,
            }],
        });
        store.appendLiveMessage('conv-1', {
            id: 'agent-1',
            role: 'agent',
            content: 'Done.\n[QAAP record: /]\n\n---\n\n[QAAP visual verification]',
            createdAt: 2,
        });
        expect(store.getDocument('conv-1')?.messages).to.have.length(1);
        expect(store.getDocument('conv-1')?.messages[0]?.content).to.contain('[QAAP visual verification]');
    });

    it('reconciles a cached optimistic row when a peer message interleaves first', () => {
        const store = new QaapThreadStore();
        store.setDocument({
            id: 'conv-1',
            cwd: '/workspace/demo',
            agentId: 'qaiq',
            title: 'Demo',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 3,
            messages: [
                { id: 'user-1', role: 'user', content: 'hola', createdAt: 1 },
                { id: 'pending-user-2', role: 'user', content: 'como estas?', createdAt: 2 },
                { id: 'agent-peer', role: 'agent', content: 'working', createdAt: 3 },
            ],
        });

        store.appendLiveMessage('conv-1', {
            id: 'user-2',
            role: 'user',
            content: 'como estas?',
            clientMessageId: 'pending-user-2',
            createdAt: 4,
        });

        expect(store.getDocument('conv-1')?.messages.map(message => message.id)).to.deep.equal([
            'user-1',
            'user-2',
            'agent-peer',
        ]);
    });

    it('listStreamingSummaries returns only active threads', () => {
        const store = new QaapThreadStore();
        store.applySummarySnapshot([{
            cwd: '/workspace/demo',
            conversations: [
                summary({ id: 'idle', status: 'idle' }),
                summary({ id: 'live', status: 'streaming' }),
            ],
        }]);
        expect(store.listStreamingSummaries().map(entry => entry.id)).to.deep.equal(['live']);
    });

    it('reconciles a failed terminal update with the same timestamp as the final stream delta', () => {
        const store = new QaapThreadStore();
        store.upsertSummary(summary({ status: 'streaming', updatedAt: 42 }));
        store.upsertSummary(summary({ status: 'failed', updatedAt: 42, lastMessagePreview: 'Agent interrupted (exit 144).' }));

        expect(store.getSummary('conv-1')?.status).to.equal('failed');
        expect(store.listStreamingSummaries()).to.have.length(0);
    });

    it('getVariantsForBaseCwd groups isolated worktree threads under the base repo', () => {
        const store = new QaapThreadStore();
        store.applySummarySnapshot([
            {
                cwd: '/tmp/qaap-parallel-abc',
                conversations: [
                    summary({
                        id: 'variant',
                        cwd: '/tmp/qaap-parallel-abc',
                        parallelBaseCwd: '/workspace/demo',
                        title: 'Variant',
                    }),
                ],
            },
            {
                cwd: '/workspace/demo',
                conversations: [summary({ id: 'main', cwd: '/workspace/demo' })],
            },
        ]);
        expect(store.getVariantsForBaseCwd('/workspace/demo').map(entry => entry.id)).to.deep.equal(['variant']);
        expect(store.getSummariesForCwd('/workspace/demo').map(entry => entry.id)).to.deep.equal(['main']);
    });

    it('subscribe selector skips duplicate emissions', () => {
        const store = new QaapThreadStore();
        store.upsertSummary(summary());
        let calls = 0;
        const disposable = store.subscribe(
            () => { calls++; },
            snapshot => snapshot.summariesById.get('conv-1')?.title,
            'conv-1',
        );
        store.upsertSummary(summary({ title: 'Renamed' }));
        store.upsertSummary(summary({ title: 'Renamed' }));
        disposable.dispose();
        expect(calls).to.equal(2);
    });
});
