// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_REMOTE_LIVE_MAX_BYTES,
    type QaapRemoteLiveHeader,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapHandoffMessageDocument, QaapConversationHandoffState } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { createQaapHandoffSnapshot, QaapHandoffError, qaapLocalHandoffGit } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import type { QaapAgentConversation, QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapHandoffConversationService, type QaapHandoffCaller } from './qaap-handoff-conversation-service';
import { mergeQaapRemoteLive, nextQaapRemoteLiveRevisions, sanitizeQaapRemoteLiveState, toQaapRemoteLiveStoredMessage } from './qaap-handoff-remote-live';
import {
    createHandoffSpecRepos,
    FakeHandoffStore,
    FakeWorktrees,
    git,
    sampleConversation,
    type QaapHandoffSpecRepos,
} from './test/qaap-handoff-fakes';

const ALICE: QaapHandoffCaller = {
    kind: 'authenticated', userLogin: 'alice', sessionId: 'tenant-backend:alice',
    session: { accessToken: 'gh-token', user: { provider: 'github', login: 'alice', name: 'Alice' } },
};
const BOB: QaapHandoffCaller = { ...ALICE, userLogin: 'bob', session: { ...ALICE.session, user: { ...ALICE.session.user, login: 'bob' } } };
const DEVICE = 'device-aaaa-1111';
const T0 = 1_800_000_000_000;

/** A revision as the computer writes it: 8 lower-case hex digits. */
const rev = (n: number): string => n.toString(16).padStart(8, '0');

/** A message as the computer sends it on the wire. */
function wire(id: string, content: string, extra: Record<string, unknown> = {}): QaapHandoffMessageDocument {
    return { id, role: id.startsWith('u') ? 'user' : 'agent', content, createdAt: T0, ...extra } as unknown as QaapHandoffMessageDocument;
}

/** A message as the cloud keeps it. */
function kept(id: string, content: string): QaapAgentMessage {
    return { id, role: id.startsWith('u') ? 'user' : 'agent', content, createdAt: T0, executionLocation: 'local' };
}

function header(messages: QaapHandoffMessageDocument[], order: Array<readonly [string, string]>, patch: Partial<QaapRemoteLiveHeader> = {}): QaapRemoteLiveHeader {
    return { epoch: 3, seq: 10, order, messages, state: { running: true, title: 'Task', updatedAt: T0 }, ...patch };
}

function refusal(action: () => unknown, code: string): void {
    try {
        action();
    } catch (error) {
        expect(error).to.be.instanceOf(QaapHandoffError);
        expect((error as QaapHandoffError).code).to.equal(code);
        return;
    }
    expect.fail(`expected ${code}`);
}

/** A cloud copy of a task the computer holds: lease local at epoch 3, moved to DEVICE. */
function heldByComputer(patch: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id: 'conv-1', cwd: '/repo', agentId: 'claude', title: 'Task', status: 'idle', createdAt: T0, updatedAt: T0, ownerLogin: 'alice',
        messages: [kept('u1', 'count to 20'), kept('a1', 'counting')],
        handoff: { state: 'local', epoch: 3, movedToDevice: { deviceId: DEVICE, at: T0 }, lastSyncAt: T0 },
        ...patch,
    };
}

/** The store slice the live view writes to: the fake, plus the method the real store has (see `applyRemoteLive`). */
class LiveFakeStore extends FakeHandoffStore {
    applyRemoteLive(id: string, next: QaapAgentConversation, changed: readonly QaapAgentMessage[]): QaapAgentConversation | undefined {
        const previous = this.conversations.get(id);
        if (!previous || !next.handoff?.live) {
            return undefined;
        }
        const stored = { ...next, status: previous.status };
        this.conversations.set(id, stored);
        this.announced.push(...changed.map(message => message.id));
        return stored;
    }

    readonly announced: string[] = [];
}

describe('Remote live view: merge of a push (pure)', () => {

    it('applies a first push: every listed message is new, in order, and announced once', () => {
        const merged = mergeQaapRemoteLive([], new Map(), header([wire('u1', 'count'), wire('a1', 'counting')], [['u1', rev(1)], ['a1', rev(2)]]));
        expect(merged.messages.map(message => message.id)).to.deep.equal(['u1', 'a1']);
        expect(merged.changed.map(message => message.id)).to.deep.equal(['u1', 'a1']);
        expect(merged.missing).to.deep.equal([]);
    });

    it('replaces a changed message by id; a message with the revision it holds is not announced again', () => {
        const existing = [kept('u1', 'count'), kept('a1', 'counting')];
        const held = new Map([['u1', rev(1)], ['a1', rev(2)]]);
        const merged = mergeQaapRemoteLive(existing, held, header([wire('a1', 'done')], [['u1', rev(1)], ['a1', rev(3)]]));
        expect(merged.messages.map(message => message.content)).to.deep.equal(['count', 'done']);
        expect(merged.changed.map(message => message.id)).to.deep.equal(['a1']);
        expect(merged.missing).to.deep.equal([]);
        const again = mergeQaapRemoteLive(existing, held, header([wire('u1', 'count')], [['u1', rev(1)], ['a1', rev(2)]]));
        expect(again.changed).to.deep.equal([]);
    });

    it('drops what the order no longer lists (a rewind on the computer)', () => {
        const merged = mergeQaapRemoteLive([kept('u1', 'count'), kept('a1', 'counting')], new Map([['u1', rev(1)], ['a1', rev(2)]]),
            header([], [['a1', rev(2)]]));
        expect(merged.messages.map(message => message.id)).to.deep.equal(['a1']);
        expect(merged.changed).to.deep.equal([]);
    });

    it('asks again for a message it holds with another revision, when that message is among the last 30 of the order', () => {
        const merged = mergeQaapRemoteLive([kept('u1', 'count'), kept('a1', 'counting')], new Map([['u1', rev(1)], ['a1', rev(2)]]),
            header([], [['u1', rev(1)], ['a1', rev(9)]]));
        expect(merged.missing).to.deep.equal(['a1']);
        expect(merged.messages.map(message => message.content)).to.deep.equal(['count', 'counting']);
    });

    it('does not ask for a difference older than the last 30 of the order', () => {
        const ids = Array.from({ length: 31 }, (_, index) => `m${index}`);
        const existing = ids.map(id => kept(id, id));
        const held = new Map(ids.map((id, index) => [id, rev(index + 1)] as const));
        const order = ids.map((id, index) => [id, index === 0 ? rev(99) : rev(index + 1)] as const);
        const merged = mergeQaapRemoteLive(existing, held, header([], order));
        expect(merged.missing).to.deep.equal([]);
        expect(merged.messages[0].content).to.equal('m0');
    });

    it('asks for every listed message it has no message for', () => {
        const merged = mergeQaapRemoteLive([], new Map(), header([], [['u1', rev(1)], ['a1', rev(2)]]));
        expect(merged.missing).to.deep.equal(['u1', 'a1']);
        expect(merged.messages).to.deep.equal([]);
    });

    it('after a tenant restart it knows no revision, so the last messages of the order are asked for again', () => {
        const merged = mergeQaapRemoteLive([kept('u1', 'count'), kept('a1', 'counting')], new Map(), header([], [['u1', rev(1)], ['a1', rev(2)]]));
        expect(merged.missing).to.deep.equal(['u1', 'a1']);
    });

    it('keeps the list of fields only: no taskId, runActive, attachments or contextPreamble, and records where it ran', () => {
        const message = toQaapRemoteLiveStoredMessage(wire('a1', 'ok', {
            taskId: 'task-local-1', runActive: true, attachments: [{ id: 'x' }], contextPreamble: 'secret preamble', unknownField: 1,
            clientMessageId: 'remote-1', turnVerdict: { status: 'done' },
        }));
        expect(message).to.not.have.any.keys('taskId', 'runActive', 'attachments', 'contextPreamble', 'unknownField');
        expect(message).to.include({ id: 'a1', content: 'ok', clientMessageId: 'remote-1', executionLocation: 'local' });
        expect(message.turnVerdict).to.deep.equal({ status: 'done' });
    });

    it('keeps the ids of the queued messages one turn answered together, bounded, and only when they are ids', () => {
        const batched = { batchedFromMessageIds: ['q1', 'q2'], batchedFromClientMessageIds: ['remote-1', 'remote-2'] };
        expect(toQaapRemoteLiveStoredMessage(wire('u2', 'both', { role: 'user', ...batched }))).to.deep.include(batched);
        const odd = toQaapRemoteLiveStoredMessage(wire('u2', 'both', { role: 'user', batchedFromMessageIds: ['q1', 7, 'x'.repeat(201)], batchedFromClientMessageIds: 'q1' }));
        expect(odd.batchedFromMessageIds).to.deep.equal(['q1']);
        expect(odd).to.not.have.property('batchedFromClientMessageIds');
    });

    it('refuses an empty order for a task that has messages, changing nothing', () => {
        refusal(() => mergeQaapRemoteLive([kept('u1', 'count')], new Map(), header([], [])), 'bad_request');
    });

    it('refuses a message listed twice in the order', () => {
        refusal(() => mergeQaapRemoteLive([], new Map(), header([], [['u1', rev(1)], ['u1', rev(2)]])), 'bad_request');
    });

    it('refuses a message that fails the import checks: wrong role, content not text, bad id', () => {
        refusal(() => mergeQaapRemoteLive([], new Map(), header([wire('u1', 'x', { role: 'system' })], [['u1', rev(1)]])), 'bad_request');
        refusal(() => mergeQaapRemoteLive([], new Map(), header([wire('u1', 42 as unknown as string)], [['u1', rev(1)]])), 'bad_request');
        refusal(() => mergeQaapRemoteLive([], new Map(), header([wire('x'.repeat(201), 'x')], [['x'.repeat(201), rev(1)]])), 'bad_request');
    });

    it('refuses a single message over the protocol maximum of 256 KB', () => {
        refusal(() => mergeQaapRemoteLive([], new Map(), header([wire('a1', 'x'.repeat(300_000))], [['a1', rev(1)]])), 'bad_request');
    });

    it('refuses a push whose messages together exceed the 2 MiB bound, whatever each one weighs', () => {
        const ids = Array.from({ length: 9 }, (_, index) => `a${index}`);
        const messages = ids.map(id => wire(id, 'x'.repeat(240_000)));
        expect(JSON.stringify(messages).length).to.be.greaterThan(QAAP_REMOTE_LIVE_MAX_BYTES);
        refusal(() => mergeQaapRemoteLive([], new Map(), header(messages, ids.map(id => [id, rev(1)] as const))), 'bad_request');
    });

    it('refuses an order longer than 5000 ids', () => {
        const order = Array.from({ length: 5001 }, (_, index) => [`m${index}`, rev(1)] as const);
        refusal(() => mergeQaapRemoteLive([], new Map(), header([], order)), 'bad_request');
    });

    it('answers the revisions the cloud holds after a push: the brought ones get the computer\'s, a kept one keeps its own', () => {
        const messages = [kept('u1', 'count'), kept('a1', 'done')];
        const revisions = nextQaapRemoteLiveRevisions(header([wire('a1', 'done')], [['u1', rev(2)], ['a1', rev(3)]]), new Map([['u1', rev(1)]]), messages);
        expect(revisions.get('u1')).to.equal(rev(1));
        expect(revisions.get('a1')).to.equal(rev(3));
    });

    it('sanitizes the state: known fields only, the title and the activity label bounded', () => {
        const state = sanitizeQaapRemoteLiveState({ running: true, title: 'x'.repeat(400), updatedAt: T0, activityLabel: 'y'.repeat(200), secret: 'z' } as never);
        expect(state.title).to.have.length(300);
        expect(state.activityLabel).to.have.length(200);
        expect(state).to.not.have.property('secret');
    });
});

describe('Remote live view: the cloud copy and the lease', () => {
    let store: LiveFakeStore;
    let clock: number;

    function makeService(): QaapHandoffConversationService {
        const raw = new QaapHandoffConversationService() as unknown as Record<string, unknown>;
        raw.store = store;
        raw.now = () => clock;
        return raw as unknown as QaapHandoffConversationService;
    }

    beforeEach(() => {
        store = new LiveFakeStore();
        store.upsertHandoffConversation(heldByComputer());
        clock = T0;
    });

    describe('authorize (the phone asks who may control the task)', () => {
        it('names the computer that holds the task, at its epoch, to the owner', () => {
            expect(makeService().authorizeRemote(ALICE, 'conv-1')).to.deep.equal({ deviceId: DEVICE, epoch: 3 });
        });

        it('answers another login as not found', () => {
            refusal(() => makeService().authorizeRemote(BOB, 'conv-1'), 'not_found');
        });

        it('answers an unknown conversation as not found', () => {
            refusal(() => makeService().authorizeRemote(ALICE, 'conv-missing'), 'not_found');
        });

        it('refuses when the cloud holds the lease, a move is pending, or no computer holds the task', () => {
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { ...conv.handoff!, state: 'cloud' } }));
            refusal(() => makeService().authorizeRemote(ALICE, 'conv-1'), 'stale_epoch');
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { ...conv.handoff!, state: 'local', pendingDevice: {
                deviceId: DEVICE, requestId: 'r1', requestedAt: T0, kind: 'return', continuation: false, rootConversationId: 'conv-1' } } }));
            refusal(() => makeService().authorizeRemote(ALICE, 'conv-1'), 'stale_epoch');
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { state: 'local', epoch: 3, lastSyncAt: T0 } }));
            refusal(() => makeService().authorizeRemote(ALICE, 'conv-1'), 'stale_epoch');
        });
    });

    describe('device-live (the computer publishes)', () => {
        const message = [wire('u1', 'count to 20'), wire('a1', 'counting')] as QaapHandoffMessageDocument[];
        const order = [['u1', rev(1)], ['a1', rev(2)]] as Array<readonly [string, string]>;

        it('stores the state with its seq and time, the messages by id in order, and asks for nothing missing', () => {
            const response = makeService().receiveLive(ALICE, 'conv-1', header(message, order), DEVICE);
            expect(response).to.deep.equal({ ok: true, missing: [] });
            const stored = store.get('conv-1')!;
            expect(stored.handoff!.live).to.deep.include({ running: true, title: 'Task', seq: 10, at: T0 });
            expect(stored.messages.map(entry => entry.id)).to.deep.equal(['u1', 'a1']);
            expect(store.announced).to.deep.equal(['u1', 'a1']);
        });

        it('never changes the status: a running task is never "streaming" in the cloud, so a restart cannot resume it here', () => {
            makeService().receiveLive(ALICE, 'conv-1', header(message, order, { state: { running: true, title: 'Task', updatedAt: T0 } }), DEVICE);
            expect(store.get('conv-1')!.status).to.equal('idle');
            expect(store.get('conv-1')!.handoff!.state).to.equal('local');
        });

        it('a push that only ends the turn makes the copy newer, so the conditional GET of the phone sees it', () => {
            const service = makeService();
            service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10 }), DEVICE);
            const before = store.get('conv-1')!.updatedAt;
            service.receiveLive(ALICE, 'conv-1', header([], order, { seq: 11, state: { running: false, title: 'Task', updatedAt: T0 - 60_000 } }), DEVICE);
            const after = store.get('conv-1')!.updatedAt;
            expect(after).to.be.greaterThan(before);
            clock = T0 + 5_000;
            service.receiveLive(ALICE, 'conv-1', header([], order, { seq: 12, state: { running: false, title: 'Task', updatedAt: T0 + 900_000 } }), DEVICE);
            expect(store.get('conv-1')!.updatedAt, 'never past the time of the cloud').to.equal(T0 + 5_000);
        });

        describe('the queue of the computer', () => {
            const queued = { id: 'q1', clientMessageId: 'remote-1', content: 'and then to 30', createdAt: T0 };
            const state = (patch: object): QaapRemoteLiveHeader['state'] => ({ running: true, title: 'Task', updatedAt: T0, ...patch });
            const queue = (): unknown => store.get('conv-1')!.pendingUserMessages;

            it('is shown while it waits and gone when the computer has run it', () => {
                const service = makeService();
                service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10, state: state({ queuedCount: 1, queued: [queued] }) }), DEVICE);
                expect(queue()).to.deep.equal([queued]);
                expect(store.get('conv-1')!.handoff!.live, 'not repeated in every summary').to.not.have.property('queued');
                service.receiveLive(ALICE, 'conv-1', header([], order, { seq: 11, state: state({}) }), DEVICE);
                expect(queue()).to.equal(undefined);
            });

            it('drops what a mirror left once the computer has run it', () => {
                store.updateHandoffConversation('conv-1', conv => ({ ...conv, pendingUserMessages: [{ id: 'q1', content: 'and then to 30', createdAt: T0 }] }));
                makeService().receiveLive(ALICE, 'conv-1', header(message, order, { state: state({ running: false }) }), DEVICE);
                expect(queue()).to.equal(undefined);
            });

            it('an older computer sends only the count: a held message stays until it is in the transcript', () => {
                const service = makeService();
                store.updateHandoffConversation('conv-1', conv => ({ ...conv, pendingUserMessages: [queued, { ...queued, id: 'q2', clientMessageId: 'remote-2' }] }));
                service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10, state: state({ queuedCount: 2 }) }), DEVICE);
                expect(queue()).to.have.length(2);
                const ran = wire('u2', 'and then to 30', { role: 'user', clientMessageId: 'remote-1' });
                service.receiveLive(ALICE, 'conv-1', header([ran], [...order, ['u2', rev(3)]], { seq: 11, state: state({ queuedCount: 1 }) }), DEVICE);
                expect((queue() as Array<{ id: string }>).map(entry => entry.id)).to.deep.equal(['q2']);
            });

            it('keeps the full text a mirror brought', () => {
                store.updateHandoffConversation('conv-1', conv => ({ ...conv, pendingUserMessages: [{ ...queued, content: 'the full text' }] }));
                makeService().receiveLive(ALICE, 'conv-1', header(message, order, { state: state({ queuedCount: 1, queued: [{ ...queued, content: 'cut' }] }) }), DEVICE);
                expect(queue()).to.deep.equal([{ ...queued, content: 'the full text' }]);
            });
        });

        it('drops the state fields it does not know and bounds the title', () => {
            makeService().receiveLive(ALICE, 'conv-1', header(message, order, {
                state: { running: false, title: 'x'.repeat(400), updatedAt: T0, extra: 'nope' } as never,
            }), DEVICE);
            const live = store.get('conv-1')!.handoff!.live!;
            expect(live.title).to.have.length(300);
            expect(live).to.not.have.property('extra');
        });

        it('asks again for a message it did not receive when its revision moved on', () => {
            const service = makeService();
            service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10 }), DEVICE);
            const second = service.receiveLive(ALICE, 'conv-1', header([], [['u1', rev(1)], ['a1', rev(9)]], { seq: 11 }), DEVICE);
            expect(second.missing).to.deep.equal(['a1']);
        });

        it('after a restart of the tenant the computer is asked for the last messages again', () => {
            makeService().receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10 }), DEVICE);
            const afterRestart = makeService().receiveLive(ALICE, 'conv-1', header([], order, { seq: 11 }), DEVICE);
            expect(afterRestart.missing).to.deep.equal(['u1', 'a1']);
        });

        it('refuses a push from another computer of the same login, and one without a device', () => {
            refusal(() => makeService().receiveLive(ALICE, 'conv-1', header(message, order), 'device-other-2222'), 'stale_epoch');
            refusal(() => makeService().receiveLive(ALICE, 'conv-1', header(message, order), undefined), 'stale_epoch');
            expect(store.get('conv-1')!.handoff!.live).to.equal(undefined);
        });

        it('refuses a stale epoch, and a lease the cloud holds or that is moving', () => {
            refusal(() => makeService().receiveLive(ALICE, 'conv-1', header(message, order, { epoch: 2 }), DEVICE), 'stale_epoch');
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { ...conv.handoff!, state: 'cloud' } }));
            refusal(() => makeService().receiveLive(ALICE, 'conv-1', header(message, order), DEVICE), 'stale_epoch');
            store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { ...conv.handoff!, state: 'local', pendingDevice: {
                deviceId: DEVICE, requestId: 'r1', requestedAt: T0, kind: 'return', continuation: false, rootConversationId: 'conv-1' } } }));
            refusal(() => makeService().receiveLive(ALICE, 'conv-1', header(message, order), DEVICE), 'stale_epoch');
        });

        it('refuses a sequence number that is not newer than the last accepted one, and accepts a newer one', () => {
            const service = makeService();
            service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10 }), DEVICE);
            refusal(() => service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 10 }), DEVICE), 'stale_epoch');
            refusal(() => service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 9 }), DEVICE), 'stale_epoch');
            expect(service.receiveLive(ALICE, 'conv-1', header(message, order, { seq: 11 }), DEVICE)).to.deep.equal({ ok: true, missing: [] });
        });

        it('answers another login as not found, and a malformed header as a bad request, changing nothing', () => {
            refusal(() => makeService().receiveLive(BOB, 'conv-1', header(message, order), DEVICE), 'not_found');
            refusal(() => makeService().receiveLive(ALICE, 'conv-1', { ...header(message, order), state: { running: 'yes' } }, DEVICE), 'bad_request');
            expect(store.get('conv-1')!.handoff!.live).to.equal(undefined);
        });
    });
});

describe('Remote live view: the store writes it with the normal events', () => {
    let store: QaapAgentConversationStore;
    let events: QaapAgentConversationEvent[];
    let scheduled: number;
    let flushed: number;

    beforeEach(() => {
        store = Object.create(QaapAgentConversationStore.prototype) as QaapAgentConversationStore;
        events = [];
        scheduled = 0;
        flushed = 0;
        const fields = store as unknown as Record<string, unknown>;
        fields.conversations = new Map<string, QaapAgentConversation>();
        fields.fire = (event: QaapAgentConversationEvent): void => { events.push(event); };
        fields.schedulePersist = (): void => { scheduled++; };
        fields.flushPersist = (): void => { flushed++; };
        fields.persist = async (): Promise<void> => undefined;
    });

    function liveRow(status: QaapAgentConversation['status'] = 'idle'): QaapAgentConversation {
        return heldByComputer({ status, messages: [kept('u1', 'count to 20')] });
    }

    it('fires one message event per changed message and one remote_live event, never updated, on the debounced write', () => {
        const row = liveRow();
        store.conversations.set('conv-1', row);
        const next: QaapAgentConversation = {
            ...row, messages: [kept('u1', 'count to 20'), kept('a1', 'counting')],
            handoff: { ...row.handoff!, live: { running: true, title: 'Task', updatedAt: T0, seq: 4, at: T0 } },
        };
        const stored = store.applyRemoteLive('conv-1', next, [next.messages[1]]);
        expect(stored).to.not.equal(undefined);
        expect(events.map(event => event.type)).to.deep.equal(['message', 'remote_live']);
        expect(events.some(event => event.type === 'updated' || event.type === 'created')).to.equal(false);
        expect(scheduled).to.equal(1);
        expect(flushed).to.equal(0);
        const live = events[1];
        expect(live).to.deep.include({ type: 'remote_live', conversationId: 'conv-1', messageCount: 2, lastMessageRole: 'agent' });
        expect(live.type === 'remote_live' && live.live).to.deep.include({ seq: 4, running: true });
    });

    it('tells the open transcript what was queued, and what left the queue before the message that replaces it', () => {
        const queued = { id: 'q1', clientMessageId: 'remote-1', content: 'and then to 30', createdAt: T0 };
        const row = liveRow();
        store.conversations.set('conv-1', row);
        const live = { running: true, title: 'Task', updatedAt: T0, seq: 4, at: T0 };
        const waiting = store.applyRemoteLive('conv-1', { ...row, pendingUserMessages: [queued], handoff: { ...row.handoff!, live } }, [])!;
        expect(events.map(event => event.type), 'the state that counts it comes first').to.deep.equal(['remote_live', 'pending-queued']);
        expect(events[1]).to.deep.include({ message: queued });
        events.length = 0;
        const ran = { ...kept('u2', 'and then to 30'), clientMessageId: 'remote-1' };
        store.applyRemoteLive('conv-1', { ...waiting, messages: [...waiting.messages, ran], pendingUserMessages: undefined }, [ran]);
        expect(events.map(event => event.type)).to.deep.equal(['pending-drained', 'message', 'remote_live']);
        expect(events[0]).to.deep.include({ drainedMessageIds: ['q1'], drainedClientMessageIds: ['remote-1'] });
    });

    it('keeps the stored status: a running live view leaves the row idle, and its summary is not streaming', () => {
        store.conversations.set('conv-1', liveRow('idle'));
        const row = store.conversations.get('conv-1')!;
        store.applyRemoteLive('conv-1', { ...row, status: 'streaming', handoff: { ...row.handoff!, live: { running: true, title: 'Task', updatedAt: T0, seq: 5, at: T0 } } }, []);
        expect(store.conversations.get('conv-1')!.status).to.equal('idle');
    });

    it('refuses a conversation the store does not hold, announcing nothing', () => {
        const row = liveRow();
        const result = store.applyRemoteLive('conv-1', { ...row, handoff: { ...row.handoff!, live: { running: true, title: 'Task', updatedAt: T0, seq: 1, at: T0 } } }, []);
        expect(result).to.equal(undefined);
        expect(events).to.deep.equal([]);
    });
});

describe('Remote live view: a late mirror and the git-backed cloud copy', function (): void {
    this.timeout(60_000);
    let repos: QaapHandoffSpecRepos;
    let store: LiveFakeStore;
    let service: QaapHandoffConversationService;
    let clock: number;

    beforeEach(() => {
        repos = createHandoffSpecRepos('qaap-handoff-live-');
        store = new LiveFakeStore();
        clock = T0;
        const raw = new QaapHandoffConversationService() as unknown as Record<string, unknown>;
        raw.store = store;
        raw.worktrees = new FakeWorktrees(repos.root);
        raw.auth = {
            resolveOwnedRepositoryCwd: (_ctx: unknown, repo: string) => repo === 'github:octo/repo' ? { kind: 'ok', cwd: repos.cloud } : { kind: 'denied' },
            logSecurityEvent: () => undefined,
        };
        raw.fetchBase = async () => { git(repos.cloud, 'fetch', '-q', repos.bare, '+refs/heads/main:refs/remotes/origin/main'); };
        raw.now = () => clock;
        service = raw as unknown as QaapHandoffConversationService;
    });

    afterEach(() => repos.cleanup());

    async function mirror(clientRequestId: string): Promise<void> {
        const conv = sampleConversation(repos.local, { id: 'conv-1' });
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, repos.local, 'conv-1');
        await service.mirrorConversation(ALICE, {
            clientRequestId, epoch: 0, manifest, localPath: repos.local,
            conversation: { id: 'conv-1', title: conv.title, agentId: conv.agentId, createdAt: conv.createdAt, messages: conv.messages as never },
        }, bundle);
    }

    it('keeps the live view of a task on the computer through a mirror, and a late mirror leaves its last messages to be asked for again', async () => {
        await mirror('mirror-0001');
        store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { ...conv.handoff!, movedToDevice: { deviceId: DEVICE, at: T0 } } }));
        const order = [['u1', rev(1)], ['a1', rev(2)]] as Array<readonly [string, string]>;
        const messages = [wire('u1', 'Please fix it'), wire('a1', 'Working on it', { content: 'Working on it, done' })];
        service.receiveLive(ALICE, 'conv-1', header(messages, order, { epoch: 0, seq: 1 }), DEVICE);
        expect(store.get('conv-1')!.handoff!.live).to.deep.include({ seq: 1 });

        await mirror('mirror-0002');
        const afterMirror = store.get('conv-1')!.handoff!;
        expect(afterMirror.movedToDevice).to.deep.equal({ deviceId: DEVICE, at: T0 });
        expect(afterMirror.live).to.deep.include({ seq: 1 });

        const response = service.receiveLive(ALICE, 'conv-1', header([], order, { epoch: 0, seq: 2 }), DEVICE);
        expect(response.missing).to.deep.equal(['u1', 'a1']);
    });

    it('a manual move to the cloud starts a fresh lease without the computer marker', async () => {
        await mirror('mirror-0001');
        store.updateHandoffConversation('conv-1', conv => ({ ...conv, handoff: { ...conv.handoff!, movedToDevice: { deviceId: DEVICE, at: T0 } } }));
        const sample = sampleConversation(repos.local, { id: 'conv-1' });
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, repos.local, 'conv-1');
        await service.importConversation(ALICE, {
            clientRequestId: 'import-0001', epoch: 1, manifest, localPath: repos.local,
            conversation: { id: 'conv-1', title: sample.title, agentId: sample.agentId, createdAt: sample.createdAt, messages: sample.messages as never },
        }, bundle);
        const handoff = store.get('conv-1')!.handoff as QaapConversationHandoffState;
        expect(handoff.state).to.equal('cloud');
        expect(handoff).to.not.have.property('movedToDevice');
        expect(handoff).to.not.have.property('live');
    });
});
