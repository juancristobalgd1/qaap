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
    accepting: boolean;
}

function fixture(): Fixture {
    const conversations = new Map<string, QaapAgentConversation>();
    const emitter = new Emitter<QaapAgentConversationEvent>();
    const requests: QaapCloudHandoffTransportRequest[] = [];
    const answers: Scripted[] = [];
    const fake: Fixture = {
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
        fake.publisher.start();
        await clock.tickAsync(100);
        fake.emit(conversation([message('m1', 'one'), message('m2', 'two')]));
        await clock.tickAsync(20_000);
        expect(fake.requests).to.have.length(1);
        fake.publisher.noteCloudAnswer(true, [{ conversationId: ID, epoch: 3, ttlMs: 75_000 }]);
        await clock.tickAsync(2_000);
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
