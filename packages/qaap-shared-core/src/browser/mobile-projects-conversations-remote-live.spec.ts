// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '../common/qaap-agent-conversation-client';
import { QaapThreadStore } from '../common/qaap-thread-store';
import { dispatchServerPayloadExtracted } from './mobile-projects-conversations-streaming';

describe('remote_live server event', () => {
    interface Change { readonly kind: string; readonly conversationId: string; readonly changedFields?: readonly string[] }

    const LIVE = { running: true, title: 'Release', updatedAt: 20, seq: 4, at: 1_000 };
    const MOVED = { state: 'local', epoch: 2, movedToDevice: { deviceId: 'pc-1', at: 1 } };

    function contextWith(summaries: Map<string, Record<string, unknown>>, changes: Change[], deleted: string[] = []): {
        deletedConversationIds: Set<string>;
        threadStore: { getSummary: (id: string) => Record<string, unknown> | undefined };
        upsert: (summary: Record<string, unknown>) => { changedFields: string[]; listOrderChanged: boolean };
        emitConversationChange: (change: Change) => void;
    } {
        return {
            deletedConversationIds: new Set<string>(deleted),
            threadStore: { getSummary: (id: string) => summaries.get(id) },
            upsert: (summary: Record<string, unknown>) => {
                summaries.set(summary.id as string, summary);
                return { changedFields: [], listOrderChanged: false };
            },
            emitConversationChange: (change: Change) => { changes.push(change); },
        };
    }

    function remoteLive(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            type: 'remote_live', conversationId: 'c1', cwd: '/repo', live: LIVE, title: 'Release', updatedAt: 30, messageCount: 7,
            lastMessagePreview: 'Counting', lastMessageRole: 'agent', ...overrides,
        };
    }

    it('patches the live state and the summary fields, shows the task as streaming, and reports an updated change', () => {
        const summaries = new Map<string, Record<string, unknown>>([['c1', { id: 'c1', title: 'Old', status: 'idle', messageCount: 6, handoff: MOVED }]]);
        const changes: Change[] = [];
        dispatchServerPayloadExtracted(contextWith(summaries, changes) as never, remoteLive() as never);
        expect(summaries.get('c1')).to.deep.equal({
            id: 'c1', title: 'Release', status: 'streaming', updatedAt: 30, messageCount: 7, lastMessagePreview: 'Counting', lastMessageRole: 'agent',
            lastTurnCancelled: undefined, lastTurnBlocked: undefined, handoff: { ...MOVED, live: LIVE },
        });
        expect(changes).to.have.length(1);
        expect(changes[0]).to.deep.include({ kind: 'updated', conversationId: 'c1', cwd: '/repo' });
    });

    it('shows the task as idle again when the live state says it stopped running', () => {
        const summaries = new Map<string, Record<string, unknown>>([['c1', { id: 'c1', status: 'streaming', handoff: { ...MOVED, live: LIVE } }]]);
        dispatchServerPayloadExtracted(contextWith(summaries, []) as never, remoteLive({ live: { ...LIVE, running: false, seq: 5 } }) as never);
        expect(summaries.get('c1')!.status).to.equal('idle');
    });

    it('the end of the turn is kept although a message of the computer is newer than the cloud copy', () => {
        const threadStore = new QaapThreadStore();
        threadStore.upsertSummary({
            id: 'c1', cwd: '/repo', status: 'streaming', updatedAt: 90, messageCount: 7, handoff: { ...MOVED, live: LIVE },
        } as unknown as QaapAgentConversationSummaryDTO);
        const context = { ...contextWith(new Map(), []), threadStore, upsert: (summary: QaapAgentConversationSummaryDTO) => threadStore.upsertSummary(summary) };
        dispatchServerPayloadExtracted(context as never, remoteLive({ updatedAt: 30, live: { ...LIVE, running: false, seq: 5 }, lastTurnCancelled: true }) as never);
        expect(threadStore.getSummary('c1')).to.deep.include({ status: 'idle', updatedAt: 90, lastTurnCancelled: true });
        expect(threadStore.getSummary('c1')!.handoff!.live!.running).to.equal(false);
    });

    it('changes nothing for a conversation that is not known or was deleted', () => {
        const summaries = new Map<string, Record<string, unknown>>([['c1', { id: 'c1', status: 'idle', handoff: MOVED }]]);
        const changes: Change[] = [];
        dispatchServerPayloadExtracted(contextWith(summaries, changes) as never, remoteLive({ conversationId: 'c-unknown' }) as never);
        dispatchServerPayloadExtracted(contextWith(summaries, changes, ['c1']) as never, remoteLive() as never);
        expect(changes).to.have.length(0);
        expect(summaries.get('c1')).to.deep.equal({ id: 'c1', status: 'idle', handoff: MOVED });
    });
});
