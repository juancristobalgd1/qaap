// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { conversationHeads, QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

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

describe('QaapTrackedConversationMap heads()', () => {

    /** Five conversations loaded from disk with a hot cap of two: c1 to c3 start evicted. */
    function fixtureMap(): { map: QaapTrackedConversationMap; loads: string[] } {
        const disk = new Map<string, QaapAgentConversation>();
        const loads: string[] = [];
        const map = new QaapTrackedConversationMap();
        for (let i = 1; i <= 5; i++) {
            const conv = makeConv(`c${i}`, { updatedAt: 1000 + i, contextPreamble: 'preamble', checkpoints: [] });
            disk.set(conv.id, conv);
            map.load(conv.id, conv, `hash-${i}`);
        }
        map.attachColdStorage({
            maxHotEntries: 2,
            loadRow: id => {
                loads.push(id);
                return disk.get(id);
            },
        });
        return { map, loads };
    }

    it('yields every conversation, hot and cold, without loading a cold row', () => {
        const { map, loads } = fixtureMap();
        expect(map.coldSize).to.equal(3);
        expect([...map.heads()].map(head => head.id).sort()).to.deep.equal(['c1', 'c2', 'c3', 'c4', 'c5']);
        expect(loads).to.deep.equal([]);
    });

    it('yields no messages or other heavy fields for a cold row, and keeps its metadata', () => {
        const { map } = fixtureMap();
        const cold = [...map.heads()].find(head => head.id === 'c1')!;
        expect(cold).to.not.have.property('messages');
        expect(cold).to.not.have.property('contextPreamble');
        expect(cold).to.not.have.property('checkpoints');
        expect(cold.title).to.equal('Thread c1');
        expect(cold.updatedAt).to.equal(1001);
    });

    it('does not change LRU order, record reads or evict anything', () => {
        const { map, loads } = fixtureMap();
        const hotBefore = map.hotKeys();
        expect([...map.heads()]).to.have.lengthOf(5);
        expect([...map.heads()]).to.have.lengthOf(5);
        expect(map.hotKeys()).to.deep.equal(hotBefore);
        expect(map.coldSize).to.equal(3);
        expect(map.readSinceLastCheck()).to.deep.equal([]);
        expect(loads).to.deep.equal([]);
    });

    it('reflects a change to a hot row at once', () => {
        const { map } = fixtureMap();
        map.set('c5', makeConv('c5', { title: 'Renamed' }));
        expect([...map.heads()].find(head => head.id === 'c5')!.title).to.equal('Renamed');
    });

    it('yields the last state of a row that was changed and then evicted', () => {
        const { map, loads } = fixtureMap();
        map.set('c5', makeConv('c5', { title: 'Renamed' }));
        map.set('c6', makeConv('c6'));
        map.acknowledge(map.pendingWrites());
        map.forgetRead('c5');
        map.set('c7', makeConv('c7'));
        expect(map.coldSize).to.equal(5);
        expect([...map.heads()].find(head => head.id === 'c5')!.title).to.equal('Renamed');
        expect(loads).to.deep.equal([]);
    });

    it('drops the head of a deleted row and yields the hot copy of a hydrated one', () => {
        const { map, loads } = fixtureMap();
        expect(map.delete('c1')).to.equal(true);
        expect([...map.heads()].map(head => head.id)).to.not.include('c1');
        expect(map.get('c2')?.title).to.equal('Thread c2');
        expect(loads).to.deep.equal(['c2']);
        expect([...map.heads()].find(head => head.id === 'c2')).to.equal(map.peek('c2'));
    });

    it('visits each row once when the caller reads hot rows while iterating', () => {
        const map = new QaapTrackedConversationMap();
        map.set('h1', makeConv('h1'));
        map.set('h2', makeConv('h2'));
        map.attachColdStorage({ maxHotEntries: 10, loadRow: () => undefined });
        expect(map.coldSize).to.equal(0);
        const seen: string[] = [];
        for (const head of map.heads()) {
            seen.push(head.id);
            if (seen.length > 5) {
                break;
            }
            map.get(head.id);
        }
        expect(seen).to.deep.equal(['h1', 'h2']);
    });

    it('yields nothing after clear', () => {
        const { map } = fixtureMap();
        map.clear();
        expect([...map.heads()]).to.deep.equal([]);
    });

    it('conversationHeads yields heads of the tracked map and the values of a plain Map', () => {
        const { map } = fixtureMap();
        expect([...conversationHeads(map)].map(head => head.id).sort()).to.deep.equal(['c1', 'c2', 'c3', 'c4', 'c5']);
        const plain = new Map<string, QaapAgentConversation>([['p1', makeConv('p1')]]);
        expect([...conversationHeads(plain)].map(head => head.id)).to.deep.equal(['p1']);
    });
});
