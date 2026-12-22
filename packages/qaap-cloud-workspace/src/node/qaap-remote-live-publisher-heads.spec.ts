// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapAgentConversation, QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import type { QaapCloudHandoffTransportRequest } from './qaap-cloud-handoff-transport';
import { QaapRemoteControlService } from './qaap-remote-control-service';
import { QaapRemoteLivePublisher } from './qaap-remote-live-publisher';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

function conversation(id: string, remote: boolean): QaapAgentConversation {
    return {
        id, status: 'idle', title: `Task ${id}`, updatedAt: 1, cwd: `/work/${id}`, agentId: 'claude',
        messages: [{ id: `${id}-m1`, role: 'agent', content: 'hi', createdAt: 1 } as unknown as QaapAgentMessage],
        handoff: { state: 'local', epoch: 3 },
        ...(remote ? { remoteControl: { requestId: `req-${id}`, since: 1 } } : {}),
    } as unknown as QaapAgentConversation;
}

interface Fixture {
    readonly publisher: QaapRemoteLivePublisher;
    readonly map: QaapTrackedConversationMap;
    readonly loads: string[];
    readonly requests: QaapCloudHandoffTransportRequest[];
}

/** A publisher over a tracked map: the rows come first, so the hot cap of two evicts all but the last two. */
function fixture(rows: QaapAgentConversation[]): Fixture {
    const disk = new Map(rows.map(row => [row.id, row] as const));
    const loads: string[] = [];
    const map = new QaapTrackedConversationMap();
    for (const row of rows) {
        map.load(row.id, row, `hash-${row.id}`);
    }
    map.attachColdStorage({
        maxHotEntries: 2,
        loadRow: id => {
            loads.push(id);
            return disk.get(id);
        },
    });
    const emitter = new Emitter<QaapAgentConversationEvent>();
    const requests: QaapCloudHandoffTransportRequest[] = [];
    const store = {
        conversations: map,
        get: (id: string): QaapAgentConversation | undefined => map.get(id),
        onDidChange: emitter.event,
        hasSecretRequestPending: (): boolean => false,
        getActiveTaskIdsForConversation: (): string[] => [],
        updateHandoffConversation: (id: string, update: (current: QaapAgentConversation) => QaapAgentConversation): QaapAgentConversation | undefined => {
            const current = map.get(id);
            if (!current) {
                return undefined;
            }
            const next = update(current);
            map.set(id, next);
            return next;
        },
    };
    const settings = { get: (): { enabled: boolean; acceptRemoteTasks: boolean } => ({ enabled: true, acceptRemoteTasks: true }) };
    const transport = {
        send: async (request: QaapCloudHandoffTransportRequest): Promise<{ status: number; body: Buffer }> => {
            requests.push(request);
            return { status: 200, body: Buffer.from(JSON.stringify({ ok: true, missing: [] })) };
        },
    };
    const control = new QaapRemoteControlService();
    Object.assign(control, { store, settings, transport });
    const publisher = new QaapRemoteLivePublisher();
    Object.assign(publisher, {
        store,
        control,
        transport,
        taskRunner: { listPendingQaiqControlRequests: (): never[] => [] },
        askBroker: { count: (): number => 0 },
    });
    publisher.noteCloudAnswer(true, []);
    return { publisher, map, loads, requests };
}

describe('QaapRemoteLivePublisher passes over cold rows', function (): void {
    this.timeout(20_000);
    let clock: sinon.SinonFakeTimers;
    let publisher: QaapRemoteLivePublisher | undefined;

    beforeEach(() => {
        clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
        publisher = undefined;
    });

    afterEach(() => {
        publisher?.stop();
        clock.restore();
    });

    it('recheck passes never load a cold conversation without the computer\'s marker', () => {
        const rows = ['cold-a', 'cold-b', 'cold-c', 'cold-d', 'cold-e', 'cold-f'].map(id => conversation(id, false));
        const fake = fixture([...rows, conversation('hot-x', false), conversation('hot-y', false)]);
        publisher = fake.publisher;
        expect(fake.map.coldSize).to.equal(6);
        publisher.start();
        const recheck = (publisher as unknown as { recheck(): void }).recheck.bind(publisher);
        recheck();
        recheck();
        recheck();
        recheck();
        expect(fake.loads).to.deep.equal([]);
    });

    it('a cold conversation with the marker is still found and published, and only it is loaded', async () => {
        const rows = [conversation('cold-remote', true), ...['cold-a', 'cold-b', 'cold-c', 'cold-d'].map(id => conversation(id, false))];
        const fake = fixture([...rows, conversation('hot-x', false), conversation('hot-y', false)]);
        publisher = fake.publisher;
        expect(fake.map.coldSize).to.equal(5);
        publisher.start();
        const recheck = (publisher as unknown as { recheck(): void }).recheck.bind(publisher);
        recheck();
        recheck();
        await clock.tickAsync(10_000);
        expect(fake.requests.length).to.be.greaterThan(0);
        expect(fake.loads).to.deep.equal(['cold-remote']);
    });
});
