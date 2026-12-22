// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Emitter } from '@theia/core/lib/common/event';
import type {
    QaapCloudHandoffPowerEvent,
    QaapHandoffAutoMarker,
    QaapHandoffErrorCode,
    QaapHandoffHeartbeatRequest,
    QaapHandoffLease,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import type { QaapAgentConversation, QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import {
    QAAP_AUTO_HANDOFF_BUSY_POLL_MS,
    QAAP_AUTO_HANDOFF_TICK_MS,
    QaapAutoCloudHandoffService,
} from './qaap-auto-cloud-handoff-service';

const ENV_KEYS = ['QAAP_CLOUD_HANDOFF', 'QAAP_DESKTOP', 'QAAP_TENANT_BACKEND_MODE'] as const;
const T0 = 1_800_000_000_000;

function fail(code: QaapHandoffErrorCode): QaapHandoffError {
    return new QaapHandoffError(code, code);
}

class FakeStore {
    readonly conversations = new Map<string, QaapAgentConversation>();
    readonly cancelled: string[] = [];
    readonly posted: Array<{ id: string; content: string }> = [];
    activeTasks = new Map<string, string[]>();
    readonly changes = new Emitter<QaapAgentConversationEvent>();
    readonly settled = new Emitter<{ conversationId: string }>();
    readonly onDidChange = this.changes.event;
    readonly onDidSettleTurn = this.settled.event;
    readonly log: string[] = [];

    get(id: string): QaapAgentConversation | undefined {
        return this.conversations.get(id);
    }

    getActiveTaskIdsForConversation(id: string): string[] {
        return this.activeTasks.get(id) ?? [];
    }

    cancel(id: string): QaapAgentConversation | undefined {
        this.cancelled.push(id);
        this.log.push(`cancel:${id}`);
        return this.updateHandoffConversation(id, conv => ({ ...conv, status: 'idle' }));
    }

    updateHandoffConversation(id: string, update: (current: QaapAgentConversation) => QaapAgentConversation): QaapAgentConversation | undefined {
        const conv = this.conversations.get(id);
        if (!conv) {
            return undefined;
        }
        const next = update(conv);
        this.conversations.set(id, next);
        return next;
    }

    postUserMessage(id: string, content: string): QaapAgentConversation {
        this.log.push(`post:${id}`);
        this.posted.push({ id, content });
        return this.conversations.get(id)!;
    }
}

class FakeClient {
    readonly calls: string[] = [];
    readonly heartbeats: Array<{ id: string; request: QaapHandoffHeartbeatRequest }> = [];
    readonly mirrors: Array<{ id: string; previous?: { snapshotSha: string; messageCount: number } }> = [];
    readonly activations: Array<{ id: string; epoch: number }> = [];
    snapshotSha = 'a'.repeat(40);
    mirrorError: Error | undefined;
    heartbeatError: Error | undefined;
    disarmError: Error | undefined;
    heartbeatNeverAnswers = false;
    heartbeatGate: Promise<void> | undefined;
    activateNeverAnswers = false;
    leaseResult: QaapHandoffLease | Error = { conversationId: 'conv-1', state: 'local', epoch: 0, busy: false, mirror: true };
    bringBackError: Error | undefined;
    mirrorDelay: Promise<void> | undefined;

    constructor(private readonly store: FakeStore, private readonly log: string[]) { }

    async mirror(id: string, previous?: { snapshotSha: string; messageCount: number }): Promise<{ uploaded: boolean; snapshotSha: string; messageCount: number; epoch: number; bytes: number }> {
        this.calls.push(`mirror:${id}`);
        this.mirrors.push({ id, previous });
        if (this.mirrorDelay) {
            await this.mirrorDelay;
        }
        if (this.mirrorError) {
            throw this.mirrorError;
        }
        const conv = this.store.get(id)!;
        const messageCount = conv.messages.length;
        const same = previous?.snapshotSha === this.snapshotSha && previous.messageCount === messageCount;
        return { uploaded: !same, snapshotSha: this.snapshotSha, messageCount, epoch: conv.handoff?.epoch ?? 0, bytes: same ? 0 : 1234 };
    }

    async heartbeat(id: string, request: QaapHandoffHeartbeatRequest): Promise<QaapHandoffLease> {
        this.calls.push(`heartbeat:${id}:${request.armed}`);
        this.log.push(`heartbeat:${id}:${request.armed}`);
        this.heartbeats.push({ id, request });
        const error = request.armed === false ? this.disarmError : this.heartbeatError;
        if (request.armed !== false && this.heartbeatNeverAnswers) {
            await new Promise(() => undefined);
        }
        if (request.armed !== false) {
            await this.heartbeatGate;
        }
        if (error) {
            throw error;
        }
        return { conversationId: id, state: 'local', epoch: request.epoch, busy: false, mirror: true };
    }

    activate(id: string, epoch: number): Promise<unknown> {
        this.calls.push(`activate:${id}`);
        this.activations.push({ id, epoch });
        return this.activateNeverAnswers ? new Promise(() => undefined) : Promise.resolve({ conversationId: id, lease: { conversationId: id, state: 'cloud', epoch: epoch + 1, busy: false } });
    }

    async lease(id: string): Promise<QaapHandoffLease> {
        this.calls.push(`lease:${id}`);
        if (this.leaseResult instanceof Error) {
            throw this.leaseResult;
        }
        return { ...this.leaseResult, conversationId: id };
    }

    readonly adopted: QaapHandoffAutoMarker[] = [];
    heartbeatErrorFor: ((id: string) => Error | undefined) | undefined;
    suspendedSha: string | undefined = 's'.repeat(40);

    async snapshotSuspended(id: string): Promise<string | undefined> {
        this.calls.push(`snapshot-suspended:${id}`);
        return this.suspendedSha;
    }

    async adoptAutoCloudLease(id: string, lease: QaapHandoffLease, auto: QaapHandoffAutoMarker): Promise<void> {
        this.calls.push(`adopt:${id}`);
        this.adopted.push(auto);
        this.store.updateHandoffConversation(id, conv => ({ ...conv, handoff: { state: 'cloud', epoch: lease.epoch, baseSha: lease.baseSha, auto } }));
    }

    async bringBack(id: string): Promise<unknown> {
        this.calls.push(`bring-back:${id}`);
        if (this.bringBackError) {
            throw this.bringBackError;
        }
        // The real client brings the whole family back in one go.
        for (const member of [...this.store.conversations.values()]) {
            if (member.id === id || member.parentConversationId === id) {
                this.store.updateHandoffConversation(member.id, conv => ({ ...conv, handoff: { state: 'local', epoch: (conv.handoff?.epoch ?? 0) + 1 } }));
            }
        }
        return { ok: true };
    }
}

class FakeTransport {
    linked = true;
    unknown = false;
    statusCalls = 0;
    readonly busy: boolean[] = [];
    listener: ((event: QaapCloudHandoffPowerEvent) => void) | undefined;
    async status(): Promise<{ linked: boolean; unknown?: true }> {
        this.statusCalls++;
        return this.unknown ? { linked: false, unknown: true } : { linked: this.linked };
    }
    reportBusy(busy: boolean): void {
        this.busy.push(busy);
    }
    onPower(listener: (event: QaapCloudHandoffPowerEvent) => void): () => void {
        this.listener = listener;
        return () => { this.listener = undefined; };
    }
}

class FakeSettings {
    enabled = true;
    acceptRemoteTasks = true;
    get(): { enabled: boolean; acceptRemoteTasks: boolean } {
        return { enabled: this.enabled, acceptRemoteTasks: this.acceptRemoteTasks };
    }
    set(settings: { enabled?: boolean; acceptRemoteTasks?: boolean }): { enabled: boolean; acceptRemoteTasks: boolean } {
        this.enabled = settings.enabled ?? this.enabled;
        this.acceptRemoteTasks = settings.acceptRemoteTasks ?? this.acceptRemoteTasks;
        return { enabled: this.enabled, acceptRemoteTasks: this.acceptRemoteTasks };
    }
}

interface ScheduledTimeout {
    readonly at: number;
    readonly delay: number;
    readonly job: () => void;
    cancelled: boolean;
}

class TestableService extends QaapAutoCloudHandoffService {
    clock = T0;
    readonly timeouts: ScheduledTimeout[] = [];
    heads = new Map<string, string>();
    protected override now(): number {
        return this.clock;
    }
    protected override scheduleInterval(): unknown {
        return {};
    }
    protected override cancelInterval(): void { }
    protected override scheduleTimeout(job: () => void, delayMs: number): unknown {
        const timeout: ScheduledTimeout = { at: this.clock + delayMs, delay: delayMs, job, cancelled: false };
        this.timeouts.push(timeout);
        return timeout;
    }
    protected override cancelTimeout(timer: unknown): void {
        (timer as ScheduledTimeout).cancelled = true;
    }
    protected override async headOf(cwd: string): Promise<string | undefined> {
        return this.heads.get(cwd) ?? 'h'.repeat(40);
    }
    /** Live (not cancelled, not fired) timeouts, soonest first. */
    pending(): ScheduledTimeout[] {
        return this.timeouts.filter(timeout => !timeout.cancelled).sort((a, b) => a.at - b.at);
    }
    /** Fires the soonest live timeout and lets its work settle. */
    async fireNext(): Promise<ScheduledTimeout | undefined> {
        const next = this.pending()[0];
        if (!next) {
            return undefined;
        }
        next.cancelled = true;
        this.clock = Math.max(this.clock, next.at);
        next.job();
        await settle();
        return next;
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

describe('QaapAutoCloudHandoffService (desktop side of the automatic handoff)', () => {
    let saved: Record<string, string | undefined>;
    let store: FakeStore;
    let client: FakeClient;
    let transport: FakeTransport;
    let settings: FakeSettings;
    let service: TestableService;

    const conversation = (id: string, overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation => ({
        id, cwd: `/work/${id}`, agentId: 'claude', title: id, status: 'streaming', createdAt: 1, updatedAt: 1, ownerLogin: 'alice',
        messages: [{ id: 'u1', role: 'user', content: 'go', createdAt: 1 }], ...overrides,
    });

    const power = (event: QaapCloudHandoffPowerEvent): void => service.onPower(event);

    beforeEach(() => {
        saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_DESKTOP = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        store = new FakeStore();
        client = new FakeClient(store, store.log);
        transport = new FakeTransport();
        settings = new FakeSettings();
        const raw = new TestableService() as unknown as Record<string, unknown>;
        raw.store = store;
        raw.client = client;
        raw.transport = transport;
        raw.settingsStore = settings;
        service = raw as unknown as TestableService;
        store.conversations.set('conv-1', conversation('conv-1'));
    });

    afterEach(() => {
        service.stop();
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    async function armIt(): Promise<void> {
        await service.tick();
        await settle();
    }

    describe('arming', () => {
        it('mirrors a running conversation and arms the cloud with the longest lease (3 minutes)', async () => {
            await armIt();
            expect(client.calls).to.deep.equal(['mirror:conv-1', 'heartbeat:conv-1:true']);
            expect(client.heartbeats[0].request).to.deep.equal({ epoch: 0, armed: true, ttlMs: 180_000 });
        });

        it('does nothing while the opt-in is off, the runtime is not the desktop, or the desktop is not linked', async () => {
            settings.enabled = false;
            await armIt();
            expect(client.calls).to.deep.equal([]);
            settings.enabled = true;
            (service as unknown as { enabledCache: boolean | undefined }).enabledCache = undefined;
            delete process.env.QAAP_DESKTOP;
            await armIt();
            expect(client.calls).to.deep.equal([]);
            process.env.QAAP_DESKTOP = '1';
            transport.linked = false;
            await armIt();
            expect(client.calls).to.deep.equal([]);
            expect(transport.statusCalls).to.equal(1);
        });

        it('does not cache an unknown link answer: it asks again at the arm retry, and arms once the link can be read', async () => {
            transport.unknown = true;
            await armIt();
            expect(client.calls).to.deep.equal([]);
            expect(transport.statusCalls).to.equal(1);
            // Well inside the 30 s link cache, but an unknown answer is not cached: the retry comes at the arm interval.
            service.clock += 15_000;
            transport.unknown = false;
            await armIt();
            expect(transport.statusCalls).to.equal(2);
            expect(client.calls).to.include('mirror:conv-1');
        });

        it('leaves idle conversations and conversations that already moved alone', async () => {
            store.conversations.set('idle', conversation('idle', { status: 'idle' }));
            store.conversations.set('moved', conversation('moved', { handoff: { state: 'cloud', epoch: 1 } }));
            store.conversations.set('manual-moving', conversation('manual-moving', { handoff: { state: 'moving', epoch: 1 } }));
            store.conversations.delete('conv-1');
            await armIt();
            expect(client.calls).to.deep.equal([]);
        });

        it('arms from a store event as soon as a turn starts streaming', async () => {
            service.start();
            store.changes.fire({ type: 'updated', conversation: { id: 'conv-1', status: 'streaming' } as never });
            await settle();
            expect(client.calls).to.deep.equal(['mirror:conv-1', 'heartbeat:conv-1:true']);
        });

        it('reports a transfer in progress to the main process (system awake) and idle afterwards', async () => {
            let release: () => void = () => undefined;
            client.mirrorDelay = new Promise(resolve => { release = resolve; });
            const ticking = service.tick();
            await settle();
            expect(transport.busy).to.deep.equal([true]);
            release();
            await ticking;
            await settle();
            expect(transport.busy).to.deep.equal([true, false]);
        });

        it('says once why a conversation cannot move, and does not retry the same (cwd, HEAD)', async () => {
            client.mirrorError = fail('not_github_remote');
            await armIt();
            service.clock += 20_000;
            await armIt();
            expect(client.mirrors).to.have.length(1);
            const notices = (store.get('conv-1')!.messages.flatMap(message => message.traceEvents ?? [])).filter(event => event.id.startsWith('notice-handoff-'));
            expect(notices).to.have.length(1);
            // A new commit is a new key: it is looked at again.
            service.heads.set('/work/conv-1', 'b'.repeat(40));
            service.clock += 20_000;
            await armIt();
            expect(client.mirrors).to.have.length(2);
        });

        it('backs off after a transient failure instead of retrying in a loop', async () => {
            client.mirrorError = fail('cloud_unreachable');
            await armIt();
            service.clock += 5_000;
            await armIt();
            expect(client.mirrors).to.have.length(1);
            service.clock += 11_000;
            await armIt();
            expect(client.mirrors).to.have.length(2);
            service.clock += 20_000;
            await armIt();
            expect(client.mirrors).to.have.length(2);
        });
    });

    describe('while the turn runs', () => {
        beforeEach(async () => {
            await armIt();
            client.calls.length = 0;
        });

        it('heartbeats every 15 s', async () => {
            service.clock += 14_000;
            await armIt();
            expect(client.calls).to.deep.equal([]);
            service.clock += 2_000;
            await armIt();
            expect(client.calls.filter(call => call.startsWith('heartbeat'))).to.deep.equal(['heartbeat:conv-1:true']);
        });

        it('re-mirrors at most every 20 s, and sends nothing when nothing changed', async () => {
            service.clock += 19_000;
            await armIt();
            expect(client.mirrors).to.have.length(1);
            service.clock += 2_000;
            await armIt();
            expect(client.mirrors).to.have.length(2);
            expect(client.mirrors[1].previous).to.deep.equal({ snapshotSha: 'a'.repeat(40), messageCount: 1 });
            // A new snapshot and a new message are what make the next one an upload.
            client.snapshotSha = 'c'.repeat(40);
            service.clock += 21_000;
            await armIt();
            expect(client.mirrors).to.have.length(3);
            expect(client.mirrors[2].previous?.snapshotSha).to.equal('a'.repeat(40));
            service.clock += 21_000;
            await armIt();
            expect(client.mirrors[3].previous).to.deep.equal({ snapshotSha: 'c'.repeat(40), messageCount: 1 });
        });

        it('disarms when the turn settles, and keeps trying until the cloud confirms', async () => {
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, status: 'idle' }));
            client.disarmError = fail('cloud_unreachable');
            await armIt();
            expect(client.heartbeats.at(-1)!.request).to.deep.equal({ epoch: 0, armed: false });
            expect(service['armed'].has('conv-1')).to.equal(true);
            client.disarmError = undefined;
            await armIt();
            expect(service['armed'].has('conv-1')).to.equal(false);
            const disarms = client.heartbeats.filter(entry => entry.request.armed === false);
            expect(disarms).to.have.length(2);
            // Nothing re-arms an idle conversation.
            client.calls.length = 0;
            await armIt();
            expect(client.calls).to.deep.equal([]);
        });

        it('disarms every mirror when the opt-in is turned off', async () => {
            await service.setSettings({ enabled: false });
            expect(settings.enabled).to.equal(false);
            expect(client.heartbeats.at(-1)!.request).to.deep.equal({ epoch: 0, armed: false });
            expect(service['armed'].size).to.equal(0);
            expect(service.getSettings()).to.deep.equal({ enabled: false, acceptRemoteTasks: true });
        });

        it('stops its own turn before the cloud can take the lease (no heartbeat OK for ttl - 20 s, and a last question unanswered)', async () => {
            client.heartbeatError = fail('cloud_unreachable');
            for (const seconds of [16, 32, 46, 90, 159]) {
                service.clock = T0 + seconds * 1_000;
                await armIt();
                expect(store.cancelled, `${seconds} s`).to.deep.equal([]);
            }
            service.clock = T0 + 161_000;
            await armIt();
            expect(store.cancelled).to.deep.equal(['conv-1']);
            const handoff = store.get('conv-1')!.handoff!;
            expect(handoff).to.include({ state: 'moving', epoch: 0 });
            expect(handoff.auto).to.deep.equal({ reason: 'heartbeat_lost', at: T0 + 161_000 });
            expect(service['armed'].size).to.equal(0);
        });

        it('keeps the turn through an outage of a minute, and asks again every tick after a failure', async () => {
            client.heartbeatError = fail('cloud_unreachable');
            for (let seconds = 16; seconds <= 66; seconds += 5) {
                service.clock = T0 + seconds * 1_000;
                await armIt();
            }
            expect(client.heartbeats.length, 'a failed heartbeat does not wait 15 s for the next one').to.be.greaterThan(8);
            client.heartbeatError = undefined;
            service.clock = T0 + 71_000;
            await armIt();
            expect(store.cancelled).to.deep.equal([]);
            expect(service['armed'].get('conv-1')!.lastHeartbeatOkAt).to.equal(T0 + 71_000);
        });

        it('a late timer alone never stops the turn: the cloud is asked first, and its OK keeps the lease', async () => {
            service.clock += 10 * 60_000;
            await armIt();
            expect(store.cancelled).to.deep.equal([]);
            expect(store.get('conv-1')!.handoff).to.equal(undefined);
            expect(service['armed'].has('conv-1')).to.equal(true);
        });

        it('a late timer after the cloud took the lease stops the turn', async () => {
            client.heartbeatError = fail('stale_epoch');
            service.clock += 10 * 60_000;
            await armIt();
            expect(store.cancelled).to.deep.equal(['conv-1']);
        });

        it('the last question has a deadline of its own: a cloud that never answers cannot keep the turn past the lease', async () => {
            client.heartbeatNeverAnswers = true;
            service.clock = T0 + 161_000;
            void service.tick();
            await settle();
            expect(store.cancelled).to.deep.equal([]);
            await service.fireNext();
            expect(store.cancelled).to.deep.equal(['conv-1']);
        });

        it('a turn that ends while the last question is open is disarmed, not stopped and started again', async () => {
            client.heartbeatNeverAnswers = true;
            service.clock = T0 + 161_000;
            void service.tick();
            await settle();
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, status: 'idle' }));
            await service.fireNext();
            expect(store.cancelled).to.deep.equal([]);
            expect(store.get('conv-1')!.handoff).to.equal(undefined);
        });

        it('counts the lease from when the heartbeat was sent, not from a late answer', async () => {
            let answer: () => void = () => undefined;
            client.heartbeatGate = new Promise(resolve => { answer = resolve; });
            service.clock = T0 + 16_000;
            void service.tick();
            await settle();
            service.clock = T0 + 34_000;
            answer();
            await settle();
            expect(service['armed'].get('conv-1')!.lastHeartbeatOkAt).to.equal(T0 + 16_000);
        });

        it('does not disarm while an arming heartbeat is on its way (it could land after the disarm and arm the cloud again)', async () => {
            let answer: () => void = () => undefined;
            client.heartbeatGate = new Promise(resolve => { answer = resolve; });
            service.clock = T0 + 16_000;
            void service.tick();
            await settle();
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, status: 'idle' }));
            void service.tick();
            await settle();
            expect(client.heartbeats.at(-1)!.request.armed).to.equal(true);
            answer();
            await settle();
            await armIt();
            expect(client.heartbeats.at(-1)!.request).to.deep.equal({ epoch: 0, armed: false });
            expect(service['armed'].size).to.equal(0);
        });

        it('stops at once when the cloud answers that it already took the lease', async () => {
            client.heartbeatError = fail('stale_epoch');
            service.clock += 16_000;
            await armIt();
            expect(store.cancelled).to.deep.equal(['conv-1']);
            expect(store.get('conv-1')!.handoff).to.include({ state: 'moving' });
        });

        it('unlocking the screen without a sleep does not stop a turn whose timers ran late', async () => {
            service.clock += 10 * 60_000;
            power('unlock-screen');
            await settle();
            expect(store.cancelled).to.deep.equal([]);
            expect(service['armed'].has('conv-1')).to.equal(true);
        });

        it('judges the heartbeats by the wall clock when the computer wakes (timers froze while asleep)', async () => {
            service.clock += 10 * 60_000;
            power('resume');
            await settle();
            expect(store.cancelled).to.deep.equal(['conv-1']);
            expect(store.get('conv-1')!.handoff!.auto).to.deep.include({ reason: 'heartbeat_lost' });
        });
    });

    describe('task families', () => {
        beforeEach(() => {
            store.conversations.set('conv-1', conversation('conv-1', { status: 'idle' }));
            store.conversations.set('child-a', conversation('child-a', { status: 'streaming', parentConversationId: 'conv-1', createdAt: 2 }));
            store.conversations.set('child-b', conversation('child-b', { status: 'idle', parentConversationId: 'conv-1', createdAt: 3 }));
            store.conversations.set('unrelated', conversation('unrelated', { status: 'idle' }));
        });

        it('mirrors and arms every member of the family when one of them runs, and nothing else', async () => {
            await armIt();
            expect(client.calls.filter(call => call.startsWith('mirror:')).sort()).to.deep.equal(['mirror:child-a', 'mirror:child-b', 'mirror:conv-1']);
            expect(client.heartbeats.filter(entry => entry.request.armed === true).map(entry => entry.id).sort()).to.deep.equal(['child-a', 'child-b', 'conv-1']);
            expect([...service['armed'].keys()].sort()).to.deep.equal(['child-a', 'child-b', 'conv-1']);
            // Idle members travel as history: they are mirrored as not running.
            expect(client.mirrors.every(entry => entry.id !== 'unrelated')).to.equal(true);
        });

        it('arms all or none: when one member cannot be mirrored the ones armed meanwhile are disarmed again', async () => {
            const original = client.mirror.bind(client);
            client.mirror = async (id, previous) => {
                if (id === 'child-b') {
                    throw fail('secrets_in_unpushed_commits');
                }
                return original(id, previous);
            };
            await armIt();
            expect(service['armed'].size).to.equal(0);
            const disarmed = client.heartbeats.filter(entry => entry.request.armed === false).map(entry => entry.id).sort();
            expect(disarmed).to.deep.equal(['child-a', 'conv-1']);
            // The family is left alone for that repository state, not retried every tick.
            const attempts = client.mirrors.length;
            service.clock += 20_000;
            await armIt();
            expect(client.mirrors.length).to.equal(attempts);
        });

        it('does not arm a family with a member that already moved', async () => {
            store.conversations.set('child-b', conversation('child-b', { status: 'idle', parentConversationId: 'conv-1', handoff: { state: 'cloud', epoch: 1 } }));
            await armIt();
            expect(client.calls).to.deep.equal([]);
        });

        it('stays armed while any member runs, and disarms every member when none does', async () => {
            await armIt();
            store.updateHandoffConversation('child-a', conv => ({ ...conv, status: 'idle' }));
            client.heartbeats.length = 0;
            await armIt();
            await armIt();
            expect(client.heartbeats.filter(entry => entry.request.armed === false).map(entry => entry.id).sort()).to.deep.equal(['child-a', 'child-b', 'conv-1']);
            expect(service['armed'].size).to.equal(0);
        });

        it('arms a child that appears after the family was armed, or disarms the whole family if it cannot', async () => {
            await armIt();
            store.conversations.set('child-c', conversation('child-c', { status: 'streaming', parentConversationId: 'conv-1', createdAt: 4 }));
            service.clock += 16_000;
            await armIt();
            await settle();
            expect([...service['armed'].keys()].sort()).to.deep.equal(['child-a', 'child-b', 'child-c', 'conv-1']);
        });

        it('disarms the already armed family when a child that joins it cannot be mirrored', async () => {
            await armIt();
            expect(service['armed'].size).to.equal(3);
            const original = client.mirror.bind(client);
            client.mirror = async (id, previous) => {
                if (id === 'child-c') {
                    throw fail('secrets_in_unpushed_commits');
                }
                return original(id, previous);
            };
            store.conversations.set('child-c', conversation('child-c', { status: 'streaming', parentConversationId: 'conv-1', createdAt: 4 }));
            client.heartbeats.length = 0;
            service.clock += 16_000;
            await armIt();
            await settle();
            expect(service['armed'].size).to.equal(0);
            expect(client.heartbeats.filter(entry => entry.request.armed === false).map(entry => entry.id).sort()).to.deep.equal(['child-a', 'child-b', 'conv-1']);
        });

        it('stops the whole family when the cloud says it took one member: every running member is cancelled and parked', async () => {
            await armIt();
            store.updateHandoffConversation('child-b', conv => ({ ...conv, status: 'streaming' }));
            client.heartbeatError = fail('stale_epoch');
            service.clock += 16_000;
            await armIt();
            await settle();
            expect(store.cancelled.sort()).to.deep.equal(['child-a', 'child-b', 'conv-1']);
            for (const id of ['conv-1', 'child-a', 'child-b']) {
                expect(store.get(id)!.handoff, id).to.include({ state: 'moving' });
                expect(store.get(id)!.handoff!.auto, id).to.deep.include({ reason: 'heartbeat_lost' });
            }
            expect(store.get('unrelated')!.handoff).to.equal(undefined);
        });

        it('on suspend activates every armed member and parks a running member that was never mirrored', async () => {
            await armIt();
            store.conversations.set('child-late', conversation('child-late', { status: 'streaming', parentConversationId: 'conv-1', createdAt: 9 }));
            power('suspend');
            await settle();
            expect(client.activations.map(entry => entry.id).sort()).to.deep.equal(['child-a', 'child-b', 'conv-1']);
            for (const id of ['conv-1', 'child-a', 'child-b', 'child-late']) {
                expect(store.get(id)!.handoff, id).to.include({ state: 'moving' });
                expect(store.get(id)!.handoff!.auto, id).to.deep.include({ reason: 'suspend' });
            }
            expect(store.cancelled).to.include('child-late');
        });

        describe('on wake', () => {
            const park = (): void => {
                for (const id of ['conv-1', 'child-a', 'child-b']) {
                    store.conversations.set(id, conversation(id, {
                        status: 'idle', ...(id === 'conv-1' ? {} : { parentConversationId: 'conv-1' }),
                        handoff: { state: 'moving', epoch: 0, auto: { reason: 'suspend', at: T0 } },
                    }));
                }
            };

            it('brings the family back once, from the root, when every member is idle in the cloud', async () => {
                park();
                client.leaseResult = { conversationId: 'x', state: 'cloud', epoch: 1, busy: false, auto: { reason: 'suspend', at: T0 } };
                power('resume');
                for (let i = 0; i < 6 && service.pending().length > 0; i++) {
                    await service.fireNext();
                }
                expect(client.calls.filter(call => call.startsWith('bring-back'))).to.deep.equal(['bring-back:conv-1']);
                expect(client.calls.filter(call => call.startsWith('adopt')).sort()).to.deep.equal(['adopt:child-a', 'adopt:child-b', 'adopt:conv-1']);
            });

            it('waits while any member still works in the cloud', async () => {
                park();
                const base = { state: 'cloud' as const, epoch: 1, auto: { reason: 'suspend' as const, at: T0 } };
                client.lease = async (id: string): Promise<QaapHandoffLease> => {
                    client.calls.push(`lease:${id}`);
                    return { conversationId: id, busy: id === 'child-a', ...base };
                };
                power('resume');
                for (let i = 0; i < 4 && service.pending().length > 0; i++) {
                    await service.fireNext();
                }
                expect(client.calls.filter(call => call.startsWith('bring-back'))).to.deep.equal([]);
                expect(service.pending().length).to.be.greaterThan(0);
            });
        });
    });

    describe('suspend during the initial arm', () => {
        it('fences, activates and snapshots a conversation whose mirror finished after the suspend', async () => {
            let release: () => void = () => undefined;
            client.mirrorDelay = new Promise(resolve => { release = resolve; });
            const ticking = service.tick();
            await settle();
            power('suspend');
            expect(store.cancelled).to.deep.equal([]);
            release();
            await ticking;
            await settle();
            expect(store.cancelled).to.deep.equal(['conv-1']);
            expect(client.activations).to.deep.equal([{ id: 'conv-1', epoch: 0 }]);
            expect(client.calls).to.include('snapshot-suspended:conv-1');
            expect(store.get('conv-1')!.handoff).to.include({ state: 'moving' });
            expect(store.get('conv-1')!.handoff!.auto).to.deep.include({ reason: 'suspend' });
            expect(service['armed'].size).to.equal(0);
            // It wakes up: the reconciler picks the conversation up.
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false };
            power('resume');
            await service.fireNext();
            expect(client.calls).to.include('bring-back:conv-1');
        });

        it('also covers a suspend and wake that both happened during the arm', async () => {
            let release: () => void = () => undefined;
            client.mirrorDelay = new Promise(resolve => { release = resolve; });
            const ticking = service.tick();
            await settle();
            power('suspend');
            service.clock += 10_000;
            power('resume');
            release();
            await ticking;
            await settle();
            expect(store.cancelled).to.deep.equal(['conv-1']);
            expect(client.activations).to.have.length(1);
        });
    });

    describe('suspend', () => {
        it('cancels armed turns, parks them as moving automatically and activates the cloud without waiting', async () => {
            store.conversations.set('conv-2', conversation('conv-2', { status: 'idle' }));
            await armIt();
            client.activateNeverAnswers = true;
            power('suspend');
            expect(store.cancelled).to.deep.equal(['conv-1']);
            expect(store.get('conv-1')!.handoff).to.include({ state: 'moving', epoch: 0 });
            expect(store.get('conv-1')!.handoff!.auto).to.deep.equal({ reason: 'suspend', at: T0 });
            expect(client.activations).to.deep.equal([{ id: 'conv-1', epoch: 0 }]);
            expect(store.get('conv-2')!.handoff).to.equal(undefined);
            // Order: the turn is cancelled before the lease is parked and before the cloud is told.
            expect(client.calls.indexOf('activate:conv-1')).to.be.greaterThan(client.calls.indexOf('heartbeat:conv-1:true'));
        });

        it('snapshots the local tree at suspend and remembers its sha in the auto marker, without waiting for the cloud', async () => {
            await armIt();
            client.activateNeverAnswers = true;
            power('suspend');
            await settle();
            expect(client.calls).to.include('snapshot-suspended:conv-1');
            expect(store.get('conv-1')!.handoff!.auto).to.deep.equal({ reason: 'suspend', at: T0, suspendedSha: 's'.repeat(40) });
            // No snapshot possible: the marker stays as it was (the return will use the conflict worktree).
            client.suspendedSha = undefined;
            store.conversations.set('conv-9', conversation('conv-9'));
            service['armed'].set('conv-9', { id: 'conv-9', epoch: 0, lastHeartbeatOkAt: T0, lastHeartbeatAt: T0, lastMirrorAt: T0, lastSnapshotSha: 'x', lastMessageCount: 1,
                heartbeating: false, mirroring: false, disarming: false });
            service.stop();
            service['suspended'] = false;
            power('suspend');
            await settle();
            expect(store.get('conv-9')!.handoff!.auto).to.deep.equal({ reason: 'suspend', at: T0 });
        });

        it('keeps the suspend snapshot sha when the cloud\'s own marker is adopted', async () => {
            store.conversations.set('conv-1', conversation('conv-1', { status: 'idle', handoff: {
                state: 'moving', epoch: 0, auto: { reason: 'suspend', at: T0, suspendedSha: 's'.repeat(40) } } }));
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false, auto: { reason: 'suspend', at: T0 + 5 } };
            power('resume');
            await service.fireNext();
            expect(client.adopted).to.deep.equal([{ reason: 'suspend', at: T0 + 5, suspendedSha: 's'.repeat(40) }]);
        });

        it('ignores lock-screen style noise: only suspend moves anything, and nothing arms while suspended', async () => {
            await armIt();
            power('suspend');
            client.calls.length = 0;
            store.conversations.set('conv-3', conversation('conv-3'));
            await armIt();
            expect(client.calls).to.deep.equal([]);
        });

        it('does nothing for an unarmed conversation (nothing is in the cloud to promote)', async () => {
            settings.enabled = false;
            await armIt();
            power('suspend');
            expect(store.cancelled).to.deep.equal([]);
            expect(client.activations).to.deep.equal([]);
        });
    });

    describe('wake', () => {
        const park = (auto: QaapHandoffAutoMarker = { reason: 'suspend', at: T0 }): void => {
            store.conversations.set('conv-1', conversation('conv-1', { status: 'idle', handoff: { state: 'moving', epoch: 0, auto, uploadedSha: 'a'.repeat(40) } }));
        };

        it('cloud finished: adopts the lease and brings the work back', async () => {
            park();
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false, baseSha: 'a'.repeat(40), auto: { reason: 'suspend', at: T0 } };
            power('resume');
            await settle();
            await service.fireNext();
            expect(client.calls).to.deep.equal(['lease:conv-1', 'adopt:conv-1', 'bring-back:conv-1']);
            expect(store.get('conv-1')!.handoff).to.include({ state: 'local' });
            expect(store.get('conv-1')!.handoff).to.not.have.property('auto');
            expect(service['reconcilers'].size).to.equal(0);
            expect(store.posted).to.deep.equal([]);
        });

        it('cloud still working: adopts, shows it is finishing there, and polls every 8 s until it can bring it back', async () => {
            park();
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: true, auto: { reason: 'suspend', at: T0 } };
            power('resume');
            await service.fireNext();
            expect(client.calls).to.deep.equal(['lease:conv-1', 'adopt:conv-1']);
            expect(store.get('conv-1')!.handoff).to.include({ state: 'cloud', epoch: 1 });
            expect(store.get('conv-1')!.handoff!.auto).to.deep.equal({ reason: 'suspend', at: T0 });
            const poll = service.pending()[0];
            expect(poll.delay).to.equal(QAAP_AUTO_HANDOFF_BUSY_POLL_MS);
            client.calls.length = 0;
            await service.fireNext();
            expect(client.calls).to.deep.equal(['lease:conv-1']);
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false };
            client.calls.length = 0;
            await service.fireNext();
            expect(client.calls).to.deep.equal(['lease:conv-1', 'bring-back:conv-1']);
        });

        it('mirror never promoted: disarms first and only after the cloud confirmed gives the lease back and resumes locally', async () => {
            park({ reason: 'heartbeat_lost', at: T0 });
            client.leaseResult = { conversationId: 'conv-1', state: 'local', epoch: 0, busy: false, mirror: true };
            // The first disarm is lost: no local resume, no split brain.
            client.disarmError = fail('cloud_unreachable');
            power('resume');
            await service.fireNext();
            expect(store.get('conv-1')!.handoff).to.include({ state: 'moving' });
            expect(store.posted).to.deep.equal([]);
            expect(service.pending()[0].delay).to.equal(1_000);
            client.disarmError = undefined;
            client.heartbeats.length = 0;
            store.log.length = 0;
            await service.fireNext();
            expect(client.heartbeats.map(entry => entry.request)).to.deep.equal([{ epoch: 0, armed: false }]);
            // The disarm is confirmed before the lease is restored and before the turn is resumed.
            expect(store.log).to.deep.equal(['heartbeat:conv-1:false', 'post:conv-1']);
            const handoff = store.get('conv-1')!.handoff!;
            expect(handoff).to.include({ state: 'local', epoch: 0 });
            expect(handoff).to.not.have.property('auto');
            expect(store.posted).to.have.length(1);
            // No sleep happened: the message does not claim one.
            expect(store.posted[0].content).to.match(/lost contact with Qaaq cloud/).and.not.match(/sleep/);
            expect(service['reconcilers'].size).to.equal(0);
        });

        it('promoted between the lease read and the disarm: looks again and takes the cloud branch', async () => {
            park();
            client.leaseResult = { conversationId: 'conv-1', state: 'local', epoch: 0, busy: false, mirror: true };
            client.disarmError = fail('stale_epoch');
            power('resume');
            await service.fireNext();
            expect(store.posted).to.deep.equal([]);
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false };
            client.calls.length = 0;
            await service.fireNext();
            expect(client.calls).to.deep.equal(['lease:conv-1', 'adopt:conv-1', 'bring-back:conv-1']);
            expect(store.posted).to.deep.equal([]);
        });

        it('the cloud has no copy at all: resumes locally', async () => {
            park();
            client.leaseResult = fail('not_found');
            power('resume');
            await service.fireNext();
            expect(store.get('conv-1')!.handoff).to.include({ state: 'local' });
            expect(store.posted).to.have.length(1);
            expect(store.posted[0].content, 'a real sleep').to.match(/went to sleep/);
            expect(client.heartbeats).to.deep.equal([]);
        });

        it('counts resume and unlock-screen of the same wake once, and a later wake again', async () => {
            park();
            client.leaseResult = fail('cloud_unreachable');
            power('resume');
            power('unlock-screen');
            await settle();
            expect(service.pending()).to.have.length(1);
            service.clock += 4_000;
            power('unlock-screen');
            await settle();
            // Still one live reconciler timer: a new wake restarts the schedule instead of stacking.
            expect(service.pending()).to.have.length(1);
            expect(service.pending()[0].delay).to.equal(0);
        });

        it('backs off 1, 2, 4, 8, 15 s and then every 15 s while the cloud cannot be reached', async () => {
            park();
            client.leaseResult = fail('cloud_unreachable');
            power('resume');
            const delays: number[] = [];
            for (let i = 0; i < 8; i++) {
                await service.fireNext();
                delays.push(service.pending()[0].delay);
            }
            expect(delays).to.deep.equal([1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000]);
        });

        it('does not retry a failing bring-back in a tight loop, surfaces it once, and gives up for the manual button', async () => {
            park();
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false };
            client.bringBackError = fail('return_too_large');
            power('resume');
            await service.fireNext();
            const delays: number[] = [];
            for (let i = 0; i < 4; i++) {
                delays.push(service.pending()[0].delay);
                await service.fireNext();
            }
            expect(delays.every(delay => delay >= 30_000)).to.equal(true);
            expect(client.calls.filter(call => call.startsWith('bring-back'))).to.have.length(5);
            expect(service.pending()).to.deep.equal([]);
            const notices = store.get('conv-1')!.messages.flatMap(message => message.traceEvents ?? []).filter(event => event.id.startsWith('notice-handoff-back-'));
            expect(notices).to.have.length(1);
            // The housekeeping tick does not start it all over again.
            await service.tick();
            expect(service.pending()).to.deep.equal([]);
            // A new wake gives it one more go.
            service.clock += 60_000;
            power('resume');
            expect(service.pending()).to.have.length(1);
        });

        it('picks up a conversation that was moving when the backend restarted', async () => {
            park();
            client.leaseResult = { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false };
            await service.tick();
            await service.fireNext();
            expect(client.calls).to.include('bring-back:conv-1');
        });

        it('never resumes or brings back while the computer is still asleep', async () => {
            await armIt();
            power('suspend');
            client.calls.length = 0;
            await service.tick();
            expect(client.calls).to.deep.equal([]);
            expect(service.pending()).to.deep.equal([]);
        });
    });

    describe('diagnostic log', () => {
        let lines: string[];
        let original: typeof console.info;
        beforeEach(() => {
            lines = [];
            original = console.info;
            console.info = (...args: unknown[]) => { lines.push(args.join(' ')); };
        });
        afterEach(() => { console.info = original; });
        const mine = (): string[] => lines.filter(line => line.startsWith('[qaap-auto-handoff] '));

        it('says at startup whether it is enabled and linked, and why it does not start elsewhere', async () => {
            transport.linked = false;
            settings.enabled = false;
            service.onStart();
            await settle();
            expect(mine()).to.include('[qaap-auto-handoff] started: enabled=false linked=false flag=true desktop=true power=subscribed');
            lines.length = 0;
            delete process.env.QAAP_DESKTOP;
            service.onStart();
            expect(mine()[0]).to.contain('not started: flag=true desktop=false');
        });

        it('logs each arm decision with its reason, once until the reason changes, without paths', async () => {
            settings.enabled = false;
            await armIt();
            await armIt();
            expect(mine()).to.deep.equal(['[qaap-auto-handoff] not arming conv-1: disabled']);
            transport.linked = false;
            await service.setSettings({ enabled: true });
            await settle();
            await armIt();
            transport.linked = true;
            (service as unknown as { linkedCache: unknown }).linkedCache = undefined;
            client.mirrorError = fail('not_github_remote');
            service.clock += 60_000;
            await armIt();
            client.mirrorError = undefined;
            service.heads.set('/work/conv-1', 'b'.repeat(40));
            service.clock += 60_000;
            await armIt();
            const text = mine().join('\n');
            expect(text).to.contain('setting changed: enabled=true');
            expect(text).to.contain('not arming conv-1: not_linked');
            expect(text.match(/not_linked/g)).to.have.length(1);
            expect(text).to.contain('arm failed conv-1: not_github_remote');
            expect(text).to.match(/mirror ok conv-1: epoch=0 sha=aaaaaaaa bytes=\d+ messages=\d+; armed \(ttl 180s\)/);
            expect(text).to.not.contain('/work/');
        });

        it('logs power events, the suspend decision, activate and the wake reconciliation', async () => {
            await armIt();
            lines.length = 0;
            power('suspend');
            await settle();
            power('resume');
            await settle();
            const text = mine().join('\n');
            expect(text).to.contain('power event received: suspend (armed=1 suspended=false served=true)');
            expect(text).to.contain('suspend: moving conv-1');
            expect(text).to.contain('fencing conv-1: reason=suspend');
            expect(text).to.contain('activate sent conv-1: epoch=0');
            expect(text).to.contain('activate ok conv-1');
            expect(text).to.contain('wake: reconciling 1 conversation(s)');
        });
    });

    it('does nothing outside the desktop runtime', async () => {
        delete process.env.QAAP_DESKTOP;
        service.start();
        await service.tick();
        power('suspend');
        expect(client.calls).to.deep.equal([]);
        expect(store.cancelled).to.deep.equal([]);
    });

    it('subscribes to power events through the transport and stops listening on stop()', () => {
        service.start();
        expect(transport.listener).to.be.a('function');
        service.stop();
        expect(transport.listener).to.equal(undefined);
        expect(QAAP_AUTO_HANDOFF_TICK_MS).to.equal(5_000);
    });

    describe('backup refs', () => {
        const day = 24 * 60 * 60 * 1000;
        let repo: string;

        beforeEach(() => {
            repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-auto-refs-')));
            execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
            fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
            execFileSync('git', ['add', '-A'], { cwd: repo });
            for (const [name, seconds] of [['old', Math.floor((Date.now() - 8 * day) / 1000)], ['recent', Math.floor((Date.now() - day) / 1000)], ['pending', Math.floor((Date.now() - 9 * day) / 1000)]] as const) {
                const sha = execFileSync('git', ['-c', 'user.name=Spec', '-c', 'user.email=spec@example.com', 'commit-tree', '-m', name, execFileSync('git', ['write-tree'], { cwd: repo, encoding: 'utf8' }).trim()],
                    { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${seconds} +0000`, GIT_AUTHOR_DATE: `${seconds} +0000` } }).trim();
                execFileSync('git', ['update-ref', `refs/qaap/handoff/conv-${name}/suspended`, sha], { cwd: repo });
            }
            execFileSync('git', ['update-ref', 'refs/qaap/handoff/conv-old/out', execFileSync('git', ['rev-parse', 'refs/qaap/handoff/conv-old/suspended'], { cwd: repo, encoding: 'utf8' }).trim()], { cwd: repo });
        });

        afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

        it('deletes suspend backups after 7 days, but not newer ones, other refs, or one still being settled', async () => {
            store.conversations.set('conv-old', conversation('conv-old', { cwd: repo, status: 'idle' }));
            store.conversations.set('conv-recent', conversation('conv-recent', { cwd: repo, status: 'idle' }));
            store.conversations.set('conv-pending', conversation('conv-pending', { cwd: repo, status: 'idle', handoff: { state: 'cloud', epoch: 1, auto: { reason: 'suspend', at: 1 } } }));
            const deleted = await service.cleanupSuspendedRefs(Date.now());
            expect(deleted).to.deep.equal(['refs/qaap/handoff/conv-old/suspended']);
            const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/qaap/handoff/'], { cwd: repo, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
            expect(refs).to.deep.equal(['refs/qaap/handoff/conv-old/out', 'refs/qaap/handoff/conv-pending/suspended', 'refs/qaap/handoff/conv-recent/suspended']);
        });
    });
});
