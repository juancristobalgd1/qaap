// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { dispatchServerPayloadExtracted } from './mobile-projects-conversations-streaming';

describe('secret_pending server event', () => {
    interface Change { readonly kind: string; readonly conversationId: string; readonly changedFields?: readonly string[] }

    function contextWith(summaries: Map<string, Record<string, unknown>>, changes: Change[]): {
        deletedConversationIds: Set<string>;
        threadStore: { getSummary: (id: string) => Record<string, unknown> | undefined };
        upsert: (summary: Record<string, unknown>) => { changedFields: string[]; listOrderChanged: boolean };
        emitConversationChange: (change: Change) => void;
    } {
        return {
            deletedConversationIds: new Set<string>(),
            threadStore: { getSummary: (id: string) => summaries.get(id) },
            upsert: (summary: Record<string, unknown>) => {
                summaries.set(summary.id as string, summary);
                return { changedFields: ['secretRequestPending'], listOrderChanged: false };
            },
            emitConversationChange: (change: Change) => { changes.push(change); },
        };
    }

    it('patches only the live flag onto the stored summary and tells the transcript about that change', () => {
        const summaries = new Map<string, Record<string, unknown>>([['c1', { id: 'c1', title: 'Release', status: 'idle' }]]);
        const changes: Change[] = [];
        dispatchServerPayloadExtracted(contextWith(summaries, changes) as never, {
            type: 'secret_pending', conversationId: 'c1', cwd: '/repo', secretRequestPending: true,
        } as never);
        expect(summaries.get('c1')).to.deep.equal({ id: 'c1', title: 'Release', status: 'idle', secretRequestPending: true });
        expect(changes).to.have.length(1);
        expect(changes[0]).to.deep.include({ kind: 'updated', conversationId: 'c1', changedFields: ['secretRequestPending'] });
    });

    it('clears the flag when nothing waits any more', () => {
        const summaries = new Map<string, Record<string, unknown>>([['c1', { id: 'c1', secretRequestPending: true }]]);
        const changes: Change[] = [];
        dispatchServerPayloadExtracted(contextWith(summaries, changes) as never, {
            type: 'secret_pending', conversationId: 'c1', cwd: '/repo', secretRequestPending: false,
        } as never);
        expect(summaries.get('c1')!.secretRequestPending).to.equal(undefined);
        expect(changes).to.have.length(1);
    });

    it('changes nothing when the flag already says the same, or the conversation is not known', () => {
        const summaries = new Map<string, Record<string, unknown>>([['c1', { id: 'c1', secretRequestPending: true }]]);
        const changes: Change[] = [];
        const ctx = contextWith(summaries, changes);
        dispatchServerPayloadExtracted(ctx as never, { type: 'secret_pending', conversationId: 'c1', cwd: '/repo', secretRequestPending: true } as never);
        dispatchServerPayloadExtracted(ctx as never, { type: 'secret_pending', conversationId: 'c-unknown', cwd: '/repo', secretRequestPending: true } as never);
        expect(changes).to.have.length(0);
    });
});
