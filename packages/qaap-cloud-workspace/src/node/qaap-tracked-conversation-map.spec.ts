// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

function makeConv(id: string, overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id,
        cwd: '/workspace/demo',
        agentId: 'claude',
        title: `Thread ${id}`,
        status: 'idle',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [
            { id: `${id}-u1`, role: 'user', content: `Hello ${id}`, createdAt: 1000 },
            { id: `${id}-a1`, role: 'agent', content: `Reply ${id}`, createdAt: 2000 },
        ],
        ...overrides,
    };
}

describe('QaapTrackedConversationMap cold-storage LRU', () => {

    it('evicts clean idle conversations past maxHotEntries while keeping summaries resident', () => {
        const disk = new Map<string, QaapAgentConversation>();
        let diskReads = 0;
        const map = new QaapTrackedConversationMap();

        for (let i = 1; i <= 6; i++) {
            const conv = makeConv(`c${i}`, { updatedAt: 1000 + i });
            disk.set(conv.id, conv);
            map.load(conv.id, conv, `hash-${i}`);
        }

        map.attachColdStorage({
            maxHotEntries: 2,
            loadRow: id => {
                diskReads++;
                return disk.get(id);
            },
        });

        expect(map.size).to.equal(6);
        expect(map.hotSize).to.equal(2);
        expect(map.coldSize).to.equal(4);
        expect(diskReads).to.equal(0);

        // Listing summaries must not hydrate a single cold conversation from disk.
        const summaries = map.listSummaries();
        expect(summaries).to.have.lengthOf(6);
        expect(diskReads).to.equal(0);
        expect(map.hotKeys()).to.have.lengthOf(2);

        // Reading a cold conversation transparently hydrates it and evicts an older clean one.
        const hydrated = map.getReadOnly('c1');
        expect(hydrated?.id).to.equal('c1');
        expect(diskReads).to.equal(1);
        expect(map.hotSize).to.equal(2);
        expect(map.readSinceLastCheck()).to.deep.equal([]);
    });

    it('never evicts streaming, dirty, or pinned conversations', () => {
        const disk = new Map<string, QaapAgentConversation>();
        const map = new QaapTrackedConversationMap();

        const streaming = makeConv('stream-1', { status: 'streaming' });
        const dirty = makeConv('dirty-1');
        const pinned = makeConv('pinned-1');
        const cold = makeConv('cold-1');

        for (const c of [streaming, dirty, pinned, cold]) {
            disk.set(c.id, c);
            map.load(c.id, c, `h-${c.id}`);
        }
        map.markDirty('dirty-1');

        map.attachColdStorage({
            maxHotEntries: 1,
            loadRow: id => disk.get(id),
            isPinned: id => id === 'pinned-1',
        });

        expect(map.peek('stream-1')).to.not.equal(undefined);
        expect(map.peek('dirty-1')).to.not.equal(undefined);
        expect(map.peek('pinned-1')).to.not.equal(undefined);
        expect(map.peek('cold-1')).to.equal(undefined);
        expect(map.has('cold-1')).to.equal(true);
        expect(map.coldSize).to.equal(1);

        // Deleting a cold conversation removes it from size, summaries, and marks delete pending.
        expect(map.delete('cold-1')).to.equal(true);
        expect(map.has('cold-1')).to.equal(false);
        expect(map.size).to.equal(3);
        expect(map.pendingWrites().deletes).to.include('cold-1');
    });
});
