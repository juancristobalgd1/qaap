// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapHandoffDeviceBroker, type QaapRemoteSubmission, type QaapRemoteSubmitResult } from './qaap-handoff-device-broker';

const T0 = 1_000_000;
const DEVICE = 'device-aaaa-1111';
const OTHER = 'device-bbbb-2222';
const commandId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface FakeTimer {
    readonly job: () => void;
    readonly at: number;
    cleared: boolean;
}

/** The broker on a fake clock: timers fire in order when the test moves the clock. */
class TestBroker extends QaapHandoffDeviceBroker {
    clock = T0;
    readonly timers: FakeTimer[] = [];

    protected override now(): number {
        return this.clock;
    }

    protected override setTimer(job: () => void, ms: number): unknown {
        const timer: FakeTimer = { job, at: this.clock + ms, cleared: false };
        this.timers.push(timer);
        return timer;
    }

    protected override clearTimer(timer: unknown): void {
        if (timer) {
            (timer as FakeTimer).cleared = true;
        }
    }

    /** Moves the clock forward, running every timer that falls due on the way, in order. */
    advance(ms: number): void {
        const target = this.clock + ms;
        let due = this.nextDue(target);
        while (due) {
            this.clock = Math.max(this.clock, due.at);
            due.cleared = true;
            due.job();
            due = this.nextDue(target);
        }
        this.clock = target;
    }

    private nextDue(target: number): FakeTimer | undefined {
        return this.timers.filter(timer => !timer.cleared && timer.at <= target).sort((left, right) => left.at - right.at)[0];
    }
}

const message = (id: string, text = 'hello'): QaapRemoteSubmission => ({ id, conversationId: 'conv-1', epoch: 3, kind: 'message', message: text });

/** Lets promise callbacks run. */
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Follows a promise: `done` says whether it settled, `value` is its result once it did. */
function track<T>(promise: Promise<T>): { done: () => boolean; value: () => T | undefined } {
    let settled = false;
    let result: T | undefined;
    promise.then(answer => {
        settled = true;
        result = answer;
    }, () => {
        settled = true;
    });
    return { done: () => settled, value: () => result };
}

describe('QaapHandoffDeviceBroker: remote commands', () => {

    it('hands a command to a waiting remote poll at once, with its seq and remaining life, and answers its caller only on the device answer', async () => {
        const broker = new TestBroker();
        const poll = broker.take('alice', DEVICE, 25, { remote: true });
        const sent = track(broker.submit('alice', DEVICE, message(commandId(1))));
        const answer = await poll;
        expect(answer.requests).to.deep.equal([]);
        expect(answer.commands.map(command => command.id)).to.deep.equal([commandId(1)]);
        expect(answer.commands[0]).to.include({ conversationId: 'conv-1', epoch: 3, kind: 'message', message: 'hello' });
        expect(answer.commands[0].expiresInMs).to.equal(30_000);
        await flush();
        expect(sent.done(), 'delivered, not answered yet').to.equal(false);
        broker.settle('alice', DEVICE, [{ id: commandId(1), outcome: 'accepted' }]);
        await flush();
        expect(sent.value()).to.deep.equal({ outcome: 'accepted' });
    });

    it('a poll that did not say remote=1 is never woken by a command and never gets one', async () => {
        const broker = new TestBroker();
        const poll = track(broker.take('alice', DEVICE, 25));
        const sent = track(broker.submit('alice', DEVICE, message(commandId(1))));
        await flush();
        expect(poll.done()).to.equal(false);
        broker.advance(25_000);
        await flush();
        expect(poll.value()).to.deep.equal({ requests: [], commands: [], watch: [] });
        expect(sent.value()).to.equal('undelivered');
    });

    it('answers commands of one device in seq order, each poll taking what is due', async () => {
        const broker = new TestBroker();
        broker.submit('alice', DEVICE, message(commandId(1)));
        broker.submit('alice', DEVICE, message(commandId(2)));
        const answer = await broker.take('alice', DEVICE, 0, { remote: true });
        expect(answer.commands.map(command => command.id)).to.deep.equal([commandId(1), commandId(2)]);
        expect(answer.commands[0].seq).to.be.lessThan(answer.commands[1].seq);
        expect(await broker.take('alice', DEVICE, 0, { remote: true })).to.deep.include({ commands: [] });
    });

    it('redelivers a taken command that is not answered only after five seconds', async () => {
        const broker = new TestBroker();
        broker.submit('alice', DEVICE, message(commandId(1)));
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.have.length(1);
        const waiting = track(broker.take('alice', DEVICE, 25, { remote: true }));
        broker.advance(4_999);
        await flush();
        expect(waiting.done(), 'not yet due').to.equal(false);
        broker.advance(1);
        await flush();
        expect(waiting.value()?.commands.map(command => command.id)).to.deep.equal([commandId(1)]);
    });

    it('answers a duplicate in flight with the same answer, never queues it twice, and refuses the same id with other content', async () => {
        const broker = new TestBroker();
        const first = track(broker.submit('alice', DEVICE, message(commandId(1))));
        const second = track(broker.submit('alice', DEVICE, message(commandId(1))));
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.have.length(1);
        broker.settle('alice', DEVICE, [{ id: commandId(1), outcome: 'accepted' }]);
        await flush();
        expect(first.value()).to.deep.equal({ outcome: 'accepted' });
        expect(second.value()).to.deep.equal({ outcome: 'accepted' });
        const refused = await broker.submit('alice', DEVICE, message(commandId(1), 'other text')).catch((error: unknown) => error);
        expect(refused).to.be.instanceOf(QaapHandoffError);
        expect((refused as QaapHandoffError).code).to.equal('bad_request');
    });

    it('answers a settled command the same way for five minutes, then it is a new command', async () => {
        const broker = new TestBroker();
        broker.submit('alice', DEVICE, message(commandId(1)));
        await broker.take('alice', DEVICE, 0, { remote: true });
        broker.settle('alice', DEVICE, [{ id: commandId(1), outcome: 'stopped' }]);
        expect(await broker.submit('alice', DEVICE, message(commandId(1)))).to.deep.equal({ outcome: 'stopped' });
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.deep.equal([]);
        broker.advance(5 * 60_000);
        broker.submit('alice', DEVICE, message(commandId(1)));
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.have.length(1);
    });

    it('withdraws a command the device never took when the hold ends at twenty seconds', async () => {
        const broker = new TestBroker();
        const sent = track(broker.submit('alice', DEVICE, message(commandId(1))));
        broker.advance(20_000);
        await flush();
        expect(sent.value()).to.equal('undelivered');
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.deep.equal([]);
    });

    it('answers a taken command unconfirmed at twenty seconds, keeps it, and expires it at thirty', async () => {
        const broker = new TestBroker();
        const sent = track(broker.submit('alice', DEVICE, message(commandId(1))));
        await broker.take('alice', DEVICE, 0, { remote: true });
        broker.advance(20_000);
        await flush();
        expect(sent.value()).to.equal('unconfirmed');
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands.map(command => command.id)).to.deep.equal([commandId(1)]);
        broker.advance(10_000);
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.deep.equal([]);
    });

    it('withdraws a command when the phone hangs up before the device takes it, and keeps one the device has taken', async () => {
        const broker = new TestBroker();
        const untaken = new AbortController();
        broker.submit('alice', DEVICE, message(commandId(1)), untaken.signal);
        untaken.abort();
        await flush();
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands, 'withdrawn, never taken').to.deep.equal([]);

        const taken = new AbortController();
        broker.submit('alice', DEVICE, message(commandId(2)), taken.signal);
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.have.length(1);
        taken.abort();
        broker.advance(5_000);
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands.map(command => command.id)).to.deep.equal([commandId(2)]);
    });

    it('limits a device to five unsettled commands and refuses the sixth as busy', async () => {
        const broker = new TestBroker();
        for (let n = 1; n <= 5; n++) {
            broker.submit('alice', DEVICE, message(commandId(n)));
        }
        const refused = await broker.submit('alice', DEVICE, message(commandId(6))).catch((error: unknown) => error);
        expect((refused as QaapHandoffError).code).to.equal('busy');
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.have.length(5);
    });

    it('settles only the commands of the device its link token names, with the reason of a refusal', async () => {
        const broker = new TestBroker();
        const sent = track(broker.submit('alice', DEVICE, message(commandId(1))));
        broker.settle('alice', OTHER, [{ id: commandId(1), outcome: 'accepted' }]);
        broker.settle('bob', DEVICE, [{ id: commandId(1), outcome: 'accepted' }]);
        await flush();
        expect(sent.done(), 'another device or login cannot settle it').to.equal(false);
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).commands).to.have.length(1);
        broker.settle('alice', DEVICE, [{ id: commandId(1), outcome: 'refused', reason: 'declined' }]);
        await flush();
        expect(sent.value()).to.deep.equal({ outcome: 'refused', reason: 'declined' });
    });

    it('forget settles the device\'s commands as undelivered and forgets its capability; forgetAll touches only that login', async () => {
        const broker = new TestBroker();
        broker.setCapable('alice', DEVICE, true);
        const first = track(broker.submit('alice', DEVICE, message(commandId(1))));
        const second = track(broker.submit('alice', OTHER, message(commandId(2))));
        broker.submit('bob', DEVICE, message(commandId(3)));
        broker.forget('alice', DEVICE);
        await flush();
        expect(first.value()).to.equal('undelivered');
        expect(broker.isCapable('alice', DEVICE)).to.equal(false);
        broker.forgetAll('alice');
        await flush();
        expect(second.value()).to.equal('undelivered');
        expect((await broker.take('bob', DEVICE, 0, { remote: true })).commands.map(command => command.id)).to.deep.equal([commandId(3)]);
    });

    it('a watch wakes a waiting remote poll once; a renewal rides on the next answer; it expires after 75 seconds', async () => {
        const broker = new TestBroker();
        const poll = track(broker.take('alice', DEVICE, 25, { remote: true }));
        broker.setWatch('alice', DEVICE, { conversationId: 'conv-1', epoch: 3 });
        await flush();
        expect(poll.value()?.watch).to.deep.equal([{ conversationId: 'conv-1', epoch: 3, ttlMs: 75_000 }]);

        const waiting = track(broker.take('alice', DEVICE, 25, { remote: true }));
        broker.setWatch('alice', DEVICE, { conversationId: 'conv-1', epoch: 3 });
        await flush();
        expect(waiting.done(), 'a renewal does not wake the poll').to.equal(false);
        broker.setWatch('alice', DEVICE, { conversationId: 'conv-1', epoch: 4 });
        await flush();
        expect(waiting.value()?.watch).to.deep.equal([{ conversationId: 'conv-1', epoch: 4, ttlMs: 75_000 }]);

        broker.advance(80_000);
        expect((await broker.take('alice', DEVICE, 0, { remote: true })).watch).to.deep.equal([]);
    });

    it('a watch that starts between two polls is handed to the next poll at once, once', async () => {
        const broker = new TestBroker();
        broker.setWatch('alice', DEVICE, { conversationId: 'conv-1', epoch: 3 });
        const poll = track(broker.take('alice', DEVICE, 25, { remote: true }));
        await flush();
        expect(poll.value()?.watch).to.deep.equal([{ conversationId: 'conv-1', epoch: 3, ttlMs: 75_000 }]);
        const next = track(broker.take('alice', DEVICE, 25, { remote: true }));
        broker.setWatch('alice', DEVICE, { conversationId: 'conv-1', epoch: 3 });
        await flush();
        expect(next.done(), 'the computer already knows it').to.equal(false);
        broker.stop();
    });

    it('shutdown answers every waiting poll with nothing, settles every command in flight, and clears every timer', async () => {
        const broker = new TestBroker();
        const untaken = track(broker.submit('alice', DEVICE, message(commandId(1))));
        await broker.take('alice', OTHER, 0, { remote: true });
        const taken = track(broker.submit('alice', OTHER, message(commandId(2))));
        void broker.take('alice', OTHER, 0, { remote: true });
        const waiting = track(broker.take('bob', 'device-cccc-3333', 25, { remote: true }));
        await broker.take('alice', DEVICE, 0, { remote: true });
        broker.stop();
        await flush();
        expect(untaken.value()).to.equal('unconfirmed');
        expect(taken.value()).to.equal('unconfirmed');
        expect(waiting.value()).to.deep.equal({ requests: [], commands: [], watch: [] });
        expect(broker.timers.filter(timer => !timer.cleared)).to.deep.equal([]);
    });

    it('shutdown settles a command nobody took as undelivered', async () => {
        const broker = new TestBroker();
        const sent: Array<Promise<QaapRemoteSubmitResult>> = [broker.submit('alice', DEVICE, message(commandId(1)))];
        const answer = track(sent[0]);
        broker.stop();
        await flush();
        expect(answer.value()).to.equal('undelivered');
    });

    it('records the capability each poll reports', () => {
        const broker = new TestBroker();
        expect(broker.capability('alice', DEVICE)).to.equal(undefined);
        broker.setCapable('alice', DEVICE, true);
        expect(broker.capability('alice', DEVICE)).to.equal(true);
        expect(broker.isCapable('alice', DEVICE)).to.equal(true);
        expect(broker.isCapable('alice', OTHER)).to.equal(false);
    });
});
