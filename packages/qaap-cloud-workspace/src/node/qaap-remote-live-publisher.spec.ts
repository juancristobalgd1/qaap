// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { Emitter } from '@theia/core/lib/common/event';
import { QAAP_HANDOFF_FRAMING_CONTENT_TYPE, type QaapHandoffMessageDocument } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapRemoteLiveHeader } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { decodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import type { QaapAgentConversation, QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';
import type { QaapCloudHandoffTransport, QaapCloudHandoffTransportRequest, QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import { QaapRemoteControlService } from './qaap-remote-control-service';
import { QaapRemoteLivePublisher } from './qaap-remote-live-publisher';
import type { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';

const ID = 'conv-1';

function message(id: string, content: string, role: 'user' | 'agent' = 'agent'): QaapAgentMessage {
    return { id, role, content, createdAt: 1 } as unknown as QaapAgentMessage;
}

function conversation(messages: QaapAgentMessage[], overrides: Partial<Record<string, unknown>> = {}): QaapAgentConversation {
    return {
        id: ID, status: 'idle', title: 'Task', updatedAt: 1, cwd: '/work', agentId: 'claude', messages,
        handoff: { state: 'local', epoch: 3 }, remoteControl: { requestId: 'req-1', since: 1 },
        ...overrides,
    } as unknown as QaapAgentConversation;
}

/** A message the trimming turns into about 256 KB: many tool events with long results and arguments. */
function bigMessage(id: string): QaapAgentMessage {
    const traceEvents = Array.from({ length: 30 }, (_, index) => ({
        type: 'tool_call', id: `${id}-t${index}`, name: 'read', args: 'a'.repeat(8 * 1024), status: 'completed', result: `${index}` + 'r'.repeat(8 * 1024),
    }));
    return { id, role: 'agent', content: 'big', createdAt: 1, traceEvents } as unknown as QaapAgentMessage;
}

interface Scripted {
    readonly status: number;
    readonly body?: unknown;
}

interface Fixture {
    readonly publisher: QaapRemoteLivePublisher;
    readonly conversations: Map<string, QaapAgentConversation>;
    readonly requests: QaapCloudHandoffTransportRequest[];
    readonly answers: Scripted[];
    readonly emit: (next: QaapAgentConversation) => void;
    /** A push whose body is longer is refused with `bad_request`, as a cloud with a smaller limit would do. */
    readonly limits: { refuseAbove?: number };
    accepting: boolean;
}

function fixture(): Fixture {
    const conversations = new Map<string, QaapAgentConversation>();
    const emitter = new Emitter<QaapAgentConversationEvent>();
    const requests: QaapCloudHandoffTransportRequest[] = [];
    const answers: Scripted[] = [];
    const limits: { refuseAbove?: number } = {};
    const fake: Fixture = {
        limits,
        publisher: new QaapRemoteLivePublisher(),
        conversations,
        requests,
        answers,
        emit: (next: QaapAgentConversation): void => {
            conversations.set(next.id, next);
            emitter.fire({ type: 'updated', conversation: next } as unknown as QaapAgentConversationEvent);
        },
        accepting: true,
    };
    const store = {
        conversations,
        get: (id: string): QaapAgentConversation | undefined => conversations.get(id),
        onDidChange: emitter.event,
        hasSecretRequestPending: (): boolean => false,
        getActiveTaskIdsForConversation: (): string[] => [],
        updateHandoffConversation: (id: string, update: (current: QaapAgentConversation) => QaapAgentConversation): QaapAgentConversation | undefined => {
            const current = conversations.get(id);
            if (!current) {
                return undefined;
            }
            const next = update(current);
            conversations.set(id, next);
            return next;
        },
    };
    const settings = { get: () => ({ enabled: true, acceptRemoteTasks: fake.accepting }) };
    const transport = {
        send: async (request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> => {
            requests.push(request);
            if (limits.refuseAbove !== undefined && (request.body?.length ?? 0) > limits.refuseAbove) {
                return { status: 400, body: Buffer.from(JSON.stringify({ ok: false, error: 'bad_request' })) };
            }
            const next = answers.shift() ?? { status: 200, body: { ok: true, missing: [] } };
            return { status: next.status, body: Buffer.from(JSON.stringify(next.body ?? {})) };
        },
    };
    const control = new QaapRemoteControlService();
    Object.assign(control, { store, settings: settings as unknown as QaapAutoCloudHandoffSettingsStore, transport: transport as unknown as QaapCloudHandoffTransport });
    Object.assign(fake.publisher, {
        store: store as unknown as QaapAgentConversationStore,
        control,
        transport: transport as unknown as QaapCloudHandoffTransport,
        taskRunner: { listPendingQaiqControlRequests: (): never[] => [] } as unknown as QaapAgentTaskRunner,
        askBroker: { count: (): number => 0 } as unknown as QaapToolGateAskBroker,
    });
    return fake;
}

const header = (request: QaapCloudHandoffTransportRequest): QaapRemoteLiveHeader =>
    decodeQaapHandoffFrame<QaapRemoteLiveHeader>(request.body!).header as QaapRemoteLiveHeader;
const texts = (request: QaapCloudHandoffTransportRequest): string[] =>
    (header(request).messages as readonly QaapHandoffMessageDocument[]).map(document => document.id);

describe('QaapRemoteLivePublisher (the computer publishes the phone\'s tasks, and only those)', function (): void {
    this.timeout(20_000);
    let clock: sinon.SinonFakeTimers;
    let fake: Fixture;

    beforeEach(() => {
        clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
        fake = fixture();
    });

    afterEach(async () => {
        fake.publisher.stop();
        clock.restore();
    });

    it('publishes nothing while the cloud does not answer remote=1', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'hi')]));
        fake.publisher.noteCloudAnswer(false, []);
        fake.publisher.start();
        await clock.tickAsync(10_000);
        fake.emit(conversation([message('m1', 'hi'), message('m2', 'more')], { status: 'streaming' }));
        await clock.tickAsync(10_000);
        expect(fake.requests).to.be.empty;
    });

    it('never publishes a conversation without the computer\'s marker, even when running', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'secret work')], { remoteControl: undefined, status: 'streaming' }));
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(10_000);
        expect(fake.requests).to.be.empty;
    });

    it('sends the messages whole and in order, then nothing while nothing changes', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one'), message('m2', 'two')]));
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(100);
        expect(fake.requests).to.have.length(1);
        const request = fake.requests[0];
        expect(request).to.include({ method: 'POST', contentType: QAAP_HANDOFF_FRAMING_CONTENT_TYPE });
        expect(request.path).to.match(/\/conversations\/conv-1\/device-live$/);
        expect(texts(request)).to.deep.equal(['m1', 'm2']);
        expect(header(request).order.map(([id]) => id)).to.deep.equal(['m1', 'm2']);
        expect(header(request).epoch).to.equal(3);
        await clock.tickAsync(30_000);
        expect(fake.requests).to.have.length(1);
    });

    it('redacts the title too: it leaves the computer like a message', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')], { title: 'Deploy with ghp_0123456789abcdefghijklmnopqrstuvwxyz' }));
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(100);
        expect(fake.requests).to.have.length(1);
        expect(header(fake.requests[0]).state.title).to.equal('Deploy with [REDACTED]');
    });

    it('while nothing is watched, pushes a turn start and a turn end, with the messages of the turn at its end', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(100);
        fake.emit(conversation([message('m1', 'one')], { status: 'streaming' }));
        await clock.tickAsync(2_000);
        expect(fake.requests).to.have.length(2);
        expect(header(fake.requests[1]).state.running).to.equal(true);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'answer')], { status: 'streaming' }));
        await clock.tickAsync(3_000);
        expect(fake.requests).to.have.length(2);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'answer')], { status: 'idle' }));
        await clock.tickAsync(2_000);
        expect(fake.requests).to.have.length(3);
        expect(header(fake.requests[2]).state.running).to.equal(false);
        expect(texts(fake.requests[2])).to.deep.equal(['m2']);
        expect(fake.conversations.get(ID)?.remoteControl?.lastPushedAt).to.be.a('number');
    });

    it('a message that answers several queued ones names them all', async () => {
        const batched = { batchedFromMessageIds: ['q1', 'q2'], batchedFromClientMessageIds: ['remote-1', 'remote-2'] };
        fake.conversations.set(ID, conversation([{ ...message('u2', 'both', 'user'), ...batched } as QaapAgentMessage], { status: 'streaming' }));
        fake.publisher.start();
        fake.publisher.noteCloudAnswer(true, []);
        await clock.tickAsync(2_000);
        expect(header(fake.requests[0]).messages[0]).to.deep.include(batched);
    });

    it('pushes the queued messages, and again when one leaves the queue, although no message of the transcript changed', async () => {
        const queued = { id: 'q1', clientMessageId: 'remote-1', content: 'next\nOPENAI_API_KEY=abc123', createdAt: 5, attachments: [{ id: 'a' }], turnAgentId: 'claude' };
        fake.conversations.set(ID, conversation([message('m1', 'hi')], { status: 'streaming' }));
        fake.publisher.start();
        fake.publisher.noteCloudAnswer(true, []);
        await clock.tickAsync(2_000);
        const before = fake.requests.length;
        fake.emit(conversation([message('m1', 'hi')], { status: 'streaming', pendingUserMessages: [queued] }));
        await clock.tickAsync(2_000);
        expect(fake.requests).to.have.length(before + 1);
        expect(header(fake.requests[before]).state).to.deep.include({
            queuedCount: 1, queued: [{ id: 'q1', clientMessageId: 'remote-1', content: 'next\nOPENAI_API_KEY=[REDACTED]', createdAt: 5 }],
        });
        fake.emit(conversation([message('m1', 'hi')], { status: 'streaming' }));
        await clock.tickAsync(2_000);
        expect(fake.requests).to.have.length(before + 2);
        expect(header(fake.requests[before + 1]).state).to.not.have.any.keys('queuedCount', 'queued');
    });

    it('a watched transcript gets every change, paced to one push per 1.5 s', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.publisher.start();
        await clock.tickAsync(100);
        expect(fake.requests).to.have.length(1);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')]));
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two'), message('m3', 'three')]));
        await clock.tickAsync(1_000);
        expect(fake.requests).to.have.length(1);
        await clock.tickAsync(1_000);
        expect(fake.requests).to.have.length(2);
        expect(texts(fake.requests[1])).to.deep.equal(['m2', 'm3']);
    });

    it('sends again a message the cloud says it is missing, with the next push', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.answers.push({ status: 200, body: { ok: true, missing: ['m1'] } });
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(100);
        expect(fake.requests).to.have.length(2);
        expect(texts(fake.requests[0])).to.deep.equal(['m1']);
        expect(texts(fake.requests[1])).to.deep.equal(['m1']);
    });

    it('stops for a conversation the cloud refuses (stale epoch), until its handoff changes', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.answers.push({ status: 409, body: { error: 'stale_epoch' } });
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.publisher.start();
        await clock.tickAsync(100);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')]));
        await clock.tickAsync(10_000);
        expect(fake.requests).to.have.length(1);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')], { handoff: { state: 'local', epoch: 4 } }));
        await clock.tickAsync(2_000);
        expect(fake.requests).to.have.length(2);
        expect(header(fake.requests[1]).epoch).to.equal(4);
    });

    it('stops at 401 (not linked) until the next answer of the cloud', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.answers.push({ status: 401 });
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')]));
        fake.publisher.start();
        await clock.tickAsync(20_000);
        expect(fake.requests).to.have.length(1);
        // The unlink took the computer's marker off: a relink alone does not hand the phone's tasks back to the cloud.
        expect(fake.conversations.get(ID)?.remoteControl).to.equal(undefined);
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two'), message('m3', 'three')], { remoteControl: undefined }));
        await clock.tickAsync(5_000);
        expect(fake.requests).to.have.length(1);
    });

    it('a 401 on a push takes the marker off every conversation the computer had handed to the phone', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.conversations.set('conv-2', conversation([message('x1', 'other')], { id: 'conv-2' }));
        fake.answers.push({ status: 401 });
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.publisher.start();
        await clock.tickAsync(2_000);
        expect(fake.conversations.get(ID)?.remoteControl).to.equal(undefined);
        expect(fake.conversations.get('conv-2')?.remoteControl).to.equal(undefined);
        expect(fake.conversations.get('conv-2')?.messages.map(item => item.id)).to.deep.equal(['x1']);
    });

    it('a bad_request (too large) is never sent again with the same content: the batch shrinks, then the refused message is skipped', async () => {
        const big = (id: string): QaapAgentMessage => message(id, 'y'.repeat(300 * 1024));
        fake.conversations.set(ID, conversation([big('m1'), big('m2'), big('m3')]));
        fake.limits.refuseAbove = 10_000;
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(60_000);
        const bodies = fake.requests.map(request => request.body?.toString('base64') ?? '');
        for (let index = 1; index < bodies.length; index++) {
            expect(bodies[index]).to.not.equal(bodies[index - 1]);
        }
        // Once the batch is down to one message and refused, that message is skipped and the next one goes on alone; the last
        // push carries only the state, since nothing is left to send.
        const ids = fake.requests.map(request => texts(request));
        expect(ids.slice(-4)).to.deep.equal([['m1'], ['m2'], ['m3'], []]);
    });

    it('a small batch refused at the smallest size goes message by message, so only the refused one is skipped', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one'), message('m2', 'x'.repeat(3_000)), message('m3', 'three')]));
        fake.limits.refuseAbove = 2_000;
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(60_000);
        const ids = fake.requests.map(request => texts(request));
        expect(ids).to.deep.include(['m1']);
        expect(ids[ids.length - 1]).to.deep.equal(['m3']);
        expect(fake.requests.length).to.be.lessThan(20);
    });

    it('backs off when the state itself is refused, with no message left to skip: it never loops', async () => {
        fake.conversations.set(ID, conversation([]));
        fake.limits.refuseAbove = 1;
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.publisher.start();
        await clock.tickAsync(30_000);
        expect(fake.requests.length).to.be.within(2, 4);
    });

    it('stops asking after three rounds when the cloud keeps missing a message it was just sent', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        for (let index = 0; index < 50; index++) {
            fake.answers.push({ status: 200, body: { ok: true, missing: ['m1'] } });
        }
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(1_000);
        expect(fake.requests).to.have.length(4);
    });

    it('a 404 without a code (an older tenant during a deploy) is tried again; not_found stops', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.answers.push({ status: 404 }, { status: 404, body: { error: 'not_found' } });
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(6_000);
        expect(fake.requests).to.have.length(2);
        await clock.tickAsync(120_000);
        expect(fake.requests).to.have.length(2);
    });

    it('backs off after a failure: 5 s, then 10 s, and tries again until it succeeds', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.answers.push({ status: 500 }, { status: 500 }, { status: 200, body: { ok: true, missing: [] } });
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(4_900);
        expect(fake.requests).to.have.length(1);
        await clock.tickAsync(200);
        expect(fake.requests).to.have.length(2);
        await clock.tickAsync(9_000);
        expect(fake.requests).to.have.length(2);
        await clock.tickAsync(1_200);
        expect(fake.requests).to.have.length(3);
        await clock.tickAsync(60_000);
        expect(fake.requests).to.have.length(3);
    });

    it('turning the switch off sends one last push that says off, and nothing more until it is on again', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')], { status: 'streaming' }));
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        fake.publisher.start();
        await clock.tickAsync(100);
        fake.accepting = false;
        await clock.tickAsync(5_000);
        expect(fake.requests).to.have.length(2);
        expect(header(fake.requests[1]).state.off).to.equal(true);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')], { status: 'streaming' }));
        await clock.tickAsync(60_000);
        expect(fake.requests).to.have.length(2);
        fake.accepting = true;
        await clock.tickAsync(5_000);
        expect(fake.requests).to.have.length(3);
        expect(header(fake.requests[2]).state.off).to.equal(undefined);
    });

    it('sleeps: nothing is pushed while the computer is asleep, and the state is checked again on wake', async () => {
        fake.conversations.set(ID, conversation([message('m1', 'one')]));
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(100);
        fake.publisher.onPower('suspend');
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')], { status: 'streaming' }));
        await clock.tickAsync(60_000);
        expect(fake.requests).to.have.length(1);
        fake.publisher.onPower('resume');
        await clock.tickAsync(2_000);
        expect(fake.requests).to.have.length(2);
        expect(header(fake.requests[1]).state.running).to.equal(true);
    });

    it('keeps a push under 1 MiB of messages, and sends the rest straight away', async () => {
        const messages = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map(bigMessage);
        fake.conversations.set(ID, conversation(messages));
        fake.publisher.noteCloudAnswer(true, []);
        fake.publisher.start();
        await clock.tickAsync(100);
        expect(fake.requests.length).to.be.greaterThan(1);
        const sentIds = fake.requests.flatMap(texts);
        expect(sentIds).to.deep.equal(['b1', 'b2', 'b3', 'b4', 'b5', 'b6']);
        expect(texts(fake.requests[0]).length).to.be.lessThan(6);
    });
});

describe('QaapRemoteLivePublisher with a long transcript (real clock)', function (): void {
    this.timeout(20_000);

    it('converts 5000 messages in slices that yield to the event loop, and a change made meanwhile restarts the push in order', async () => {
        const fake = fixture();
        const messages = Array.from({ length: 5000 }, (_, index) => message(`m${index}`, `${'x'.repeat(200)} ${index}`));
        fake.conversations.set(ID, conversation(messages));
        fake.publisher.noteCloudAnswer(true, []);
        const yields = sinon.spy(global, 'setImmediate');
        try {
            fake.publisher.start();
            const pushing = (fake.publisher as unknown as { push(conversationId: string): Promise<void> }).push(ID);
            // A change while the conversion is in progress: the push that is building restarts with it, nothing is sent twice.
            fake.emit(conversation([...messages, message('late', 'change')]));
            await pushing;
            // The restarted push goes out on its own; how soon depends on the machine, so wait for it and not for a fixed time.
            const carriesLate = (): boolean => fake.requests.some(request => header(request).order.some(([id]) => id === 'late'));
            for (const deadline = Date.now() + 15_000; !carriesLate() && Date.now() < deadline;) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(carriesLate(), 'a push with the change made meanwhile').to.equal(true);
        } finally {
            yields.restore();
            fake.publisher.stop();
        }
        expect(yields.called).to.equal(true);
        expect(fake.requests.length).to.be.at.least(1);
        const seqs = fake.requests.map(request => header(request).seq);
        expect(new Set(seqs).size).to.equal(seqs.length);
        expect(seqs).to.deep.equal([...seqs].sort((a, b) => a - b));
    });
});
