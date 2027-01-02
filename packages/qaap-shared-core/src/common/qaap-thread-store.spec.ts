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

    it('summary-only subscribers (pinDocument: false) do not block DOCUMENT_CACHE_LIMIT eviction while pinned subscribers stay cached', () => {
        const store = new QaapThreadStore();
        const disposables: Array<{ dispose(): void }> = [];
        const makeDocument = (id: string, index: number): QaapAgentConversationDTO => ({
            id,
            cwd: '/workspace/demo',
            agentId: 'qaiq',
            title: `Task ${index}`,
            status: 'idle',
            createdAt: index,
            updatedAt: index,
            messages: [{ id: `m-${index}`, role: 'agent', content: `body-${index}`, createdAt: index }],
        });

        for (let i = 0; i < 60; i++) {
            const id = `conv-${i}`;
            store.upsertSummary(summary({ id, title: `Task ${i}`, updatedAt: i }));
            disposables.push(store.subscribe(
                () => undefined,
                snapshot => snapshot.summariesById.get(id)?.status,
                id,
                { pinDocument: false },
            ));
        }
        // Keep one active transcript pinned with default pinDocument: true.
        const pinnedDispose = store.subscribe(
            () => undefined,
            snapshot => snapshot.document,
            'conv-0',
        );

        for (let i = 0; i < 60; i++) {
            store.setDocument(makeDocument(`conv-${i}`, i));
        }

        const internalDocs = (store as unknown as { documents: Map<string, QaapAgentConversationDTO> }).documents;
        expect(internalDocs.size).to.equal(16);
        // Active pinned conversation was never evicted even though it was inserted first.
        expect(store.getDocument('conv-0')).to.not.equal(undefined);
        // Old unpinned conversations with summary-only subscribers were evicted.
        expect(store.getDocument('conv-1')).to.equal(undefined);
        expect(store.getDocument('conv-59')).to.not.equal(undefined);

        pinnedDispose.dispose();
        for (const disposable of disposables) {
            disposable.dispose();
        }
    });

    it('evicts excess cached documents when the last pinDocument subscriber disposes', () => {
        const store = new QaapThreadStore();
        const pinDisposables: Array<{ dispose(): void }> = [];
        for (let i = 0; i < 20; i++) {
            const id = `pinned-${i}`;
            pinDisposables.push(store.subscribe(
                () => undefined,
                snapshot => snapshot.document,
                id,
            ));
            store.setDocument({
                id,
                cwd: '/workspace/demo',
                agentId: 'qaiq',
                title: id,
                status: 'idle',
                createdAt: i,
                updatedAt: i,
                messages: [],
            });
        }
        const internalDocs = (store as unknown as { documents: Map<string, QaapAgentConversationDTO> }).documents;
        expect(internalDocs.size).to.equal(20);

        for (const disposable of pinDisposables) {
            disposable.dispose();
        }
        expect(internalDocs.size).to.equal(16);
    });

    it('deletes empty threadSubscribers buckets on dispose without clobbering replaced buckets', () => {
        const store = new QaapThreadStore();
        const internalBuckets = (store as unknown as { threadSubscribers: Map<string, Set<unknown>> }).threadSubscribers;
        const disposables: Array<{ dispose(): void }> = [];
        for (let i = 0; i < 60; i++) {
            const id = `conv-${i}`;
            disposables.push(store.subscribe(
                () => undefined,
                snapshot => snapshot.summariesById.get(id)?.status,
                id,
                { pinDocument: false },
            ));
        }
        expect(internalBuckets.size).to.equal(60);
        for (const disposable of disposables) {
            disposable.dispose();
        }
        expect(internalBuckets.size).to.equal(0);

        // Disposing an outdated subscriber after clearThread + re-subscribe must not drop the fresh bucket.
        const stale = store.subscribe(() => undefined, snapshot => snapshot.document, 'conv-rebind');
        store.clearThread('conv-rebind');
        const fresh = store.subscribe(() => undefined, snapshot => snapshot.document, 'conv-rebind');
        stale.dispose();
        expect(internalBuckets.get('conv-rebind')?.size).to.equal(1);
        fresh.dispose();
        expect(internalBuckets.size).to.equal(0);
    });

    it('emitInitial: false seeds lastValue without firing synchronously and notifies on subsequent changes', () => {
        const store = new QaapThreadStore();
        store.upsertSummary(summary({ id: 'conv-1', status: 'idle', lastMessagePreview: 'initial' }));
        const seen: Array<{ next: string | undefined; prev: string | undefined }> = [];
        const disposable = store.subscribe<string | undefined>(
            (next, prev) => { seen.push({ next, prev }); },
            snapshot => snapshot.summariesById.get('conv-1')?.lastMessagePreview,
            'conv-1',
            { pinDocument: false, emitInitial: false },
        );
        expect(seen).to.have.length(0);

        // Same value: still no emission.
        store.upsertSummary(summary({ id: 'conv-1', status: 'idle', lastMessagePreview: 'initial', updatedAt: 2 }));
        expect(seen).to.have.length(0);

        // Changed value: fires once with seeded previous value.
        store.upsertSummary(summary({ id: 'conv-1', status: 'streaming', lastMessagePreview: 'live update', updatedAt: 3 }));
        expect(seen).to.deep.equal([{ next: 'live update', prev: 'initial' }]);

        disposable.dispose();
    });
});
