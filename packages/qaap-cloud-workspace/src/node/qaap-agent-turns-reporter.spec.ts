// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapAgentConversationEvent, QaapAgentConversationSummary } from '../common/qaap-agent-conversation';
import { QaapAgentTurnsReporter } from './qaap-agent-turns-reporter';

type Summary = Pick<QaapAgentConversationSummary, 'id' | 'status' | 'handoff'>;

class FakeStore {
    readonly conversations = new Map<string, Summary>();
    readonly tasks = new Map<string, string[]>();
    readonly changes = new Emitter<QaapAgentConversationEvent>();
    readonly settled = new Emitter<{ conversationId: string }>();
    readonly onDidChange = this.changes.event;
    readonly onDidSettleTurn = this.settled.event;
    get(id: string): Summary | undefined {
        return this.conversations.get(id);
    }
    getActiveTaskIdsForConversation(id: string): string[] {
        return this.tasks.get(id) ?? [];
    }
    set(summary: Summary, type: 'created' | 'updated' = 'updated'): void {
        this.conversations.set(summary.id, summary);
        this.changes.fire({ type, conversation: summary as QaapAgentConversationSummary });
    }
}

describe('QaapAgentTurnsReporter', () => {
    let store: FakeStore;
    let reported: number[];
    let reporter: QaapAgentTurnsReporter;

    beforeEach(() => {
        store = new FakeStore();
        reported = [];
        reporter = new QaapAgentTurnsReporter();
        Object.assign(reporter, { store, transport: { reportAgentTurns: (running: number) => reported.push(running) } });
        reporter.start();
    });

    afterEach(() => {
        reporter.stop();
    });

    it('reports a streaming conversation and its end, only on changes', () => {
        store.set({ id: 'a', status: 'streaming' }, 'created');
        store.set({ id: 'a', status: 'streaming' });
        store.set({ id: 'b', status: 'streaming' });
        store.set({ id: 'a', status: 'idle' });
        store.set({ id: 'b', status: 'idle' });
        expect(reported).to.deep.equal([1, 2, 1, 0]);
    });

    it('counts a conversation with active tasks even when it is not streaming', () => {
        store.tasks.set('a', ['task-1']);
        store.set({ id: 'a', status: 'idle' });
        expect(reported).to.deep.equal([1]);
        store.tasks.set('a', []);
        store.conversations.set('a', { id: 'a', status: 'idle' });
        store.settled.fire({ conversationId: 'a' });
        expect(reported).to.deep.equal([1, 0]);
    });

    it('ignores a mirror (a cloud copy of a conversation owned elsewhere)', () => {
        store.set({ id: 'm', status: 'streaming', handoff: { state: 'local', epoch: 1, mirrorAt: 5 } as QaapAgentConversationSummary['handoff'] });
        expect(reported).to.deep.equal([]);
    });

    it('tells main that nothing runs any more when it stops', () => {
        store.set({ id: 'a', status: 'streaming' });
        reporter.stop();
        expect(reported).to.deep.equal([1, 0]);
    });
});
