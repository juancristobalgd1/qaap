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
import {
    conversationToSummary,
    preferQaapConversationSummary,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from './qaap-agent-conversation-client';
import { applyQaapRemoteLiveStatus } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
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

    it('uses an O(1) fast path for deltas on the first conversation and writes only the updated entry on fallback', () => {
        const store = new QaapThreadStore();
        const cwd = '/workspace/large';
        const folderSize = 2000;
        const conversations = Array.from({ length: folderSize }, (_, index) => summary({
            id: `c${index}`,
            cwd,
            title: `Conversation ${index}`,
            status: index === 0 ? 'streaming' : 'idle',
            createdAt: 10_000 - index * 10,
            updatedAt: 10_000 - index,
        }));
        store.applySummarySnapshot([{ cwd, conversations }]);

        const internalMap = (store as unknown as {
            summariesById: Map<string, QaapAgentConversationSummaryDTO>;
        }).summariesById;
        let sets = 0;
        let gets = 0;
        const origSet = internalMap.set.bind(internalMap);
        const origGet = internalMap.get.bind(internalMap);
        internalMap.set = (key, value) => {
            sets++;
            return origSet(key, value);
        };
        internalMap.get = key => {
            gets++;
            return origGet(key);
        };

        // 200 streaming deltas on c0 (already first, stays first) must be strictly O(1).
        const deltas = 200;
        for (let i = 1; i <= deltas; i++) {
            const current = origGet('c0')!;
            const result = store.upsertSummary({
                ...current,
                lastMessagePreview: `token ${i}`,
                // Alternate trailing slash to verify normalized cwd still hits the fast path.
                cwd: i % 2 === 0 ? `${cwd}/` : cwd,
            });
            expect(result.listOrderChanged).to.equal(false);
            expect(result.changedFields).to.deep.equal(['lastMessagePreview']);
        }
        expect(sets).to.equal(deltas);
        // Per delta: 1 get for `previous`, 1 get for `existingIds[1]`.
        expect(gets).to.equal(deltas * 2);
        expect(store.getSummariesForCwd(cwd)[0].id).to.equal('c0');
        expect(store.getSummariesForCwd(cwd)[0].lastMessagePreview).to.equal(`token ${deltas}`);

        // Fallback path: a non-first conversation promotes to streaming at index 0.
        sets = 0;
        gets = 0;
        const promoted = store.upsertSummary({
            ...origGet('c500')!,
            status: 'streaming',
            updatedAt: 20_000,
        });
        expect(promoted.listOrderChanged).to.equal(true);
        // Even on fallback sort, only the single changed summary is written to summariesById.
        expect(sets).to.equal(1);
        expect(store.getSummariesForCwd(cwd)[0].id).to.equal('c500');

        // Subsequent streaming deltas on the newly promoted c500 now take the O(1) fast path.
        sets = 0;
        gets = 0;
        for (let i = 1; i <= 50; i++) {
            store.upsertSummary({
                ...origGet('c500')!,
                lastMessagePreview: `promoted ${i}`,
            });
        }
        expect(sets).to.equal(50);
        expect(gets).to.equal(100);
    });

    it('handles single-entry folders, ties, terminal transitions, linkedWorktreeSourceCwd, derived indexes, and cwd moves', () => {
        const store = new QaapThreadStore();
        const cwdA = '/workspace/repos/acme/alpha';
        const cwdB = '/workspace/repos/acme/beta';

        // Single-entry folder fast path with linkedWorktreeSourceCwd preservation + derived index invalidation.
        store.upsertSummary(summary({
            id: 'solo',
            cwd: cwdA,
            status: 'streaming',
            updatedAt: 100,
            linkedWorktreeSourceCwd: '/workspace/source',
        }));
        expect(store.getVariantsForBaseCwd('/workspace/source').map(entry => entry.id)).to.deep.equal(['solo']);
        store.setDocument({
            id: 'solo',
            cwd: cwdA,
            agentId: 'qaiq',
            title: 'Demo',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 100,
            messages: [],
        });

        // Delta omitting linkedWorktreeSourceCwd preserves it and invalidates derived views.
        const deltaResult = store.upsertSummary(summary({
            id: 'solo',
            cwd: `${cwdA}/`,
            status: 'streaming',
            updatedAt: 100,
            lastMessagePreview: 'working...',
        }));
        expect(deltaResult.next.linkedWorktreeSourceCwd).to.equal('/workspace/source');
        expect(store.listAllSummaries()[0].lastMessagePreview).to.equal('working...');
        expect(store.getVariantsForBaseCwd('/workspace/source')[0].lastMessagePreview).to.equal('working...');

        // Terminal transition staying first still syncs cached document, notifies subscribers, and drops streaming status.
        const seenStatuses: Array<string | undefined> = [];
        const sub = store.subscribe<string | undefined>(
            status => { seenStatuses.push(status); },
            snapshot => snapshot.summariesById.get('solo')?.status,
            'solo',
        );
        const terminalResult = store.upsertSummary(summary({
            id: 'solo',
            cwd: cwdA,
            status: 'idle',
            updatedAt: 100,
            lastMessagePreview: 'done',
        }));
        sub.dispose();
        expect(terminalResult.listOrderChanged).to.equal(true);
        expect(terminalResult.changedFields).to.include('status');
        expect(store.getDocument('solo')?.status).to.equal('idle');
        expect(store.listStreamingSummaries()).to.have.length(0);
        expect(seenStatuses).to.deep.equal(['streaming', 'idle']);

        // Tie at index 0 keeps index 0 in place; terminal transition below a newer second entry reorders.
        store.upsertSummary(summary({ id: 'second', cwd: cwdA, status: 'idle', updatedAt: 150 }));
        store.upsertSummary(summary({ id: 'solo', cwd: cwdA, status: 'streaming', updatedAt: 120 }));
        expect(store.getSummariesForCwd(cwdA).map(entry => entry.id)).to.deep.equal(['solo', 'second']);
        store.upsertSummary(summary({ id: 'solo', cwd: cwdA, status: 'idle', updatedAt: 120 }));
        expect(store.getSummariesForCwd(cwdA).map(entry => entry.id)).to.deep.equal(['second', 'solo']);

        // Moving cwd removes the conversation from the previous cwd and drops linkedWorktreeSourceCwd.
        store.upsertSummary(summary({ id: 'solo', cwd: cwdB, status: 'streaming', updatedAt: 200 }));
        expect(store.getSummariesForCwd(cwdA).map(entry => entry.id)).to.deep.equal(['second']);
        expect(store.getSummariesForCwd(cwdB).map(entry => entry.id)).to.deep.equal(['solo']);
        expect(store.getSummary('solo')?.linkedWorktreeSourceCwd).to.be.undefined;
        expect(store.getVariantsForBaseCwd('/workspace/source')).to.have.length(0);

        // Moving the last conversation out of cwdA removes cwdA from clone identity index.
        expect(store.listCwdsForCloneIdentity('github:acme/alpha')).to.deep.equal([cwdA]);
        store.upsertSummary(summary({ id: 'second', cwd: cwdB, status: 'idle', updatedAt: 250 }));
        expect(store.getSummariesForCwd(cwdA)).to.have.length(0);
        expect(store.listCwdsForCloneIdentity('github:acme/alpha')).to.deep.equal([]);
        expect(store.listCwdsForCloneIdentity('github:acme/beta')).to.deep.equal([cwdB]);
    });

    it('matches full-sort reference semantics across randomized and adversarial sequences', function (): void {
        this.timeout(10_000);

        class FullSortReferenceStore extends QaapThreadStore {
            override upsertSummary(incoming: QaapAgentConversationSummaryDTO): ReturnType<QaapThreadStore['upsertSummary']> {
                const applied = applyQaapRemoteLiveStatus(incoming);
                const previous = this.summariesById.get(applied.id);
                const preferred = previous ? preferQaapConversationSummary(previous, applied) : applied;
                const previousCwd = previous ? normalizeTestCwd(previous.cwd) : undefined;
                const cwd = normalizeTestCwd(preferred.cwd);
                const next = previous?.linkedWorktreeSourceCwd && !preferred.linkedWorktreeSourceCwd
                    && previousCwd === cwd
                    ? { ...preferred, linkedWorktreeSourceCwd: previous.linkedWorktreeSourceCwd }
                    : preferred;
                const listOrderChanged = streamingSortOrderMayChange(previous, next);
                if (previousCwd !== undefined && previousCwd !== cwd) {
                    const remaining = (this.idsByCwd.get(previousCwd) ?? []).filter(id => id !== applied.id);
                    if (remaining.length === 0) {
                        this.idsByCwd.delete(previousCwd);
                        this.cwdsByCloneIdentity = undefined;
                    } else {
                        this.idsByCwd.set(previousCwd, remaining);
                    }
                }
                if (!this.idsByCwd.has(cwd)) {
                    this.cwdsByCloneIdentity = undefined;
                }
                const ids = [...(this.idsByCwd.get(cwd) ?? [])];
                const index = ids.indexOf(applied.id);
                if (index >= 0) {
                    ids.splice(index, 1);
                }
                ids.unshift(applied.id);
                const sorted = sortConversationSummaries(ids.map(id => {
                    if (id === applied.id) {
                        return next;
                    }
                    return this.summariesById.get(id)!;
                }).filter((entry): entry is QaapAgentConversationSummaryDTO => !!entry));
                this.idsByCwd.set(cwd, sorted.map(entry => entry.id));
                for (const entry of sorted) {
                    this.summariesById.set(entry.id, entry);
                }
                this.syncDocumentStatusFromSummary(next.id, next);
                this.notifyThread(applied.id);
                return {
                    previous,
                    next,
                    changedFields: computeSummaryChangedFields(previous, next),
                    listOrderChanged,
                };
            }
        }

        function normalizeTestCwd(cwd: string): string {
            let normalized = cwd.replace(/\\/g, '/');
            while (normalized.length > 1 && normalized.endsWith('/')) {
                normalized = normalized.slice(0, -1);
            }
            return normalized;
        }

        function createRng(seed: number): (bound: number) => number {
            let state = seed;
            return bound => {
                state = (state * 48271) % 2147483647;
                return state % bound;
            };
        }

        const cwds = ['/workspace/repos/acme/one', '/workspace/repos/acme/two', '/workspace/repos/acme/three'];
        const statuses: ReadonlyArray<QaapAgentConversationSummaryDTO['status']> = ['streaming', 'idle', 'settled', 'failed'];

        for (let seed = 1; seed <= 200; seed++) {
            const rng = createRng(seed);
            const actual = new QaapThreadStore();
            const expected = new FullSortReferenceStore();
            // Track IDs removed via a mismatched cwd so we don't resurrect the exact same ID in a *different* cwd
            // (production IDs are unique and blocked by deletedConversationIds; removeSummary itself is untouched).
            const staleInCwd = new Map<string, string>();
            const actualEvents: string[] = [];
            const expectedEvents: string[] = [];
            const disposables = [
                actual.subscribe<string>(
                    value => { actualEvents.push(`g:${value}`); },
                    snapshot => snapshot.summariesById.get('c0')?.lastMessagePreview ?? '',
                ),
                expected.subscribe<string>(
                    value => { expectedEvents.push(`g:${value}`); },
                    snapshot => snapshot.summariesById.get('c0')?.lastMessagePreview ?? '',
                ),
                actual.subscribe<string>(
                    value => { actualEvents.push(`t0:${value}`); },
                    snapshot => `${snapshot.summariesById.get('c0')?.status}:${snapshot.document?.status}`,
                    'c0',
                ),
                expected.subscribe<string>(
                    value => { expectedEvents.push(`t0:${value}`); },
                    snapshot => `${snapshot.summariesById.get('c0')?.status}:${snapshot.document?.status}`,
                    'c0',
                ),
            ];

            for (let step = 0; step < 100; step++) {
                const op = rng(12);
                const id = `c${rng(8)}`;
                if (op === 0) {
                    const items = Array.from({ length: rng(8) }, (_, i) => summary({
                        id: `c${i}`,
                        cwd: cwds[rng(cwds.length)],
                        status: statuses[rng(statuses.length)],
                        updatedAt: rng(6),
                        messageCount: rng(5),
                        lastMessagePreview: `snap-${step}-${i}`,
                        ...(rng(3) === 0 ? { linkedWorktreeSourceCwd: '/workspace/source' } : {}),
                    }));
                    const groups = cwds.map(cwd => ({
                        cwd,
                        conversations: items.filter(item => item.cwd === cwd),
                    }));
                    staleInCwd.clear();
                    actual.applySummarySnapshot(groups);
                    expected.applySummarySnapshot(groups);
                } else if (op <= 4) {
                    // Streaming delta / same-cwd update on existing or first conversation.
                    const existing = actual.getSummary(id);
                    const baseCwd = existing
                        ? normalizeTestCwd(existing.cwd)
                        : staleInCwd.get(id) ?? cwds[rng(cwds.length)];
                    staleInCwd.delete(id);
                    const incoming = summary({
                        ...(existing ?? {}),
                        id,
                        cwd: rng(3) === 0 ? `${baseCwd}/` : baseCwd,
                        status: existing ? existing.status : 'streaming',
                        updatedAt: existing ? existing.updatedAt + (rng(3) === 0 ? 1 : 0) : rng(6),
                        lastMessagePreview: `delta-${step}`,
                        linkedWorktreeSourceCwd: rng(2) === 0 ? undefined : existing?.linkedWorktreeSourceCwd,
                    });
                    const rActual = actual.upsertSummary(incoming);
                    const rExpected = expected.upsertSummary(incoming);
                    expect(rActual, `seed ${seed} step ${step}`).to.deep.equal(rExpected);
                } else if (op <= 8) {
                    // Arbitrary upsert: status flips, ties, cwd changes, NaN updatedAt, terminal transitions.
                    const targetCwd = staleInCwd.get(id) ?? cwds[rng(cwds.length)];
                    staleInCwd.delete(id);
                    const incoming = summary({
                        id,
                        cwd: targetCwd + (rng(4) === 0 ? '/' : ''),
                        status: statuses[rng(statuses.length)],
                        updatedAt: rng(25) === 0 ? Number.NaN : rng(6),
                        messageCount: rng(5),
                        lastMessagePreview: `upsert-${step}`,
                        ...(rng(4) === 0 ? { linkedWorktreeSourceCwd: '/workspace/source' } : {}),
                    });
                    const rActual = actual.upsertSummary(incoming);
                    const rExpected = expected.upsertSummary(incoming);
                    expect(rActual, `seed ${seed} step ${step}`).to.deep.equal(rExpected);
                } else if (op === 9) {
                    // Remove with either matching cwd or a wrong cwd (stale ID in idsByCwd).
                    const current = actual.getSummary(id);
                    const removeCwd = current && rng(2) === 0 ? current.cwd : cwds[rng(cwds.length)];
                    if (current && normalizeTestCwd(removeCwd) !== normalizeTestCwd(current.cwd)) {
                        staleInCwd.set(id, normalizeTestCwd(current.cwd));
                    }
                    expect(actual.removeSummary(id, removeCwd)).to.deep.equal(expected.removeSummary(id, removeCwd));
                } else {
                    // Cache a document to verify syncDocumentStatusFromSummary on both paths.
                    const doc: QaapAgentConversationDTO = {
                        id,
                        cwd: cwds[rng(cwds.length)],
                        agentId: 'qaiq',
                        title: `Doc ${step}`,
                        status: statuses[rng(statuses.length)],
                        createdAt: 1,
                        updatedAt: rng(6),
                        messages: [],
                    };
                    actual.setDocument(doc);
                    expected.setDocument(doc);
                }

                if (rng(2) === 0) {
                    const context = `seed ${seed} step ${step}`;
                    for (const cwd of cwds) {
                        expect(actual.getSummariesForCwd(cwd), context).to.deep.equal(expected.getSummariesForCwd(cwd));
                    }
                    expect(actual.listAllSummaries(), context).to.deep.equal(expected.listAllSummaries());
                    expect(actual.listStreamingSummaries(), context).to.deep.equal(expected.listStreamingSummaries());
                    expect(actual.getVariantsForBaseCwd('/workspace/source'), context)
                        .to.deep.equal(expected.getVariantsForBaseCwd('/workspace/source'));
                    expect(actual.listCwdsForCloneIdentity('github:acme/one'), context)
                        .to.deep.equal(expected.listCwdsForCloneIdentity('github:acme/one'));
                    expect(actual.getDocument('c0'), context).to.deep.equal(expected.getDocument('c0'));
                    expect(actualEvents, context).to.deep.equal(expectedEvents);
                }
            }

            disposables.forEach(d => d.dispose());
        }
    });
});
