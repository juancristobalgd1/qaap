// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import {
    QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS,
    type QaapHandoffDeviceRequest,
    type QaapHandoffImportHeader,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { createQaapHandoffSnapshot, QaapHandoffError, qaapLocalHandoffGit } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { decodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { assertQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { QaapHandoffConversationService, type QaapHandoffCaller } from './qaap-handoff-conversation-service';
import { QaapHandoffDeviceBroker } from './qaap-handoff-device-broker';
import { collectQaapFamilyIds, isQaapFamilyTooLarge, qaapFamilyRootId } from './qaap-handoff-family';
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

async function expectCode(promise: Promise<unknown> | (() => unknown), code: string): Promise<void> {
    try {
        await (typeof promise === 'function' ? promise() : promise);
    } catch (error) {
        expect(error).to.be.instanceOf(QaapHandoffError);
        expect((error as QaapHandoffError).code).to.equal(code);
        return;
    }
    expect.fail(`expected ${code}`);
}

describe('task families', () => {
    const node = (id: string, parentConversationId?: string, createdAt = 0): { id: string; parentConversationId?: string; createdAt: number } =>
        ({ id, ...(parentConversationId ? { parentConversationId } : {}), createdAt });

    it('is the root plus every descendant, root first, from any member, and nothing else', () => {
        const all = [node('root'), node('b', 'root', 2), node('a', 'root', 1), node('a1', 'a', 3), node('other'), node('other-child', 'other', 1), { id: 'side' }];
        expect(collectQaapFamilyIds(all, 'root')).to.deep.equal(['root', 'a', 'b', 'a1']);
        expect(collectQaapFamilyIds(all, 'a1')).to.deep.equal(['root', 'a', 'b', 'a1']);
        expect(collectQaapFamilyIds(all, 'other')).to.deep.equal(['other', 'other-child']);
        expect(collectQaapFamilyIds(all, 'side')).to.deep.equal(['side']);
        expect(collectQaapFamilyIds(all, 'missing')).to.deep.equal(['missing']);
    });

    it('survives a cycle and a parent that no longer exists', () => {
        const all = [node('a', 'b'), node('b', 'a'), node('orphan', 'gone')];
        expect(collectQaapFamilyIds(all, 'a')).to.have.members(['a', 'b']);
        const byId = new Map(all.map(item => [item.id, item]));
        expect(qaapFamilyRootId(id => byId.get(id), 'orphan')).to.equal('orphan');
    });
});

/** The requests the desktop gets from its poll (the remote-control fields are checked in their own specs). */
const takeRequests = async (broker: QaapHandoffDeviceBroker, login: string, deviceId: string, wait: number): Promise<QaapHandoffDeviceRequest[]> =>
    (await broker.take(login, deviceId, wait)).requests;

describe('QaapHandoffDeviceBroker (the desktop\'s long poll)', () => {
    class TestBroker extends QaapHandoffDeviceBroker {
        clock = T0;
        readonly timers: Array<{ job: () => void; ms: number; cancelled: boolean }> = [];
        protected override now(): number {
            return this.clock;
        }
        protected override setTimer(job: () => void, ms: number): unknown {
            const timer = { job, ms, cancelled: false };
            this.timers.push(timer);
            return timer;
        }
        protected override clearTimer(timer: unknown): void {
            (timer as { cancelled: boolean }).cancelled = true;
        }
    }
    const request = (id: string, requestedAt = T0): QaapHandoffDeviceRequest =>
        ({ requestId: `req-${id}`, conversationId: id, rootConversationId: id, kind: 'pull', continuation: false, requestedAt });

    it('answers at once with what is queued, once, and only to the device it was queued for', async () => {
        const broker = new TestBroker();
        broker.enqueue('alice', DEVICE, [request('c1'), request('c2')]);
        broker.enqueue('alice', 'device-other-2222', [request('c3')]);
        expect((await takeRequests(broker, 'alice', DEVICE, 25)).map(item => item.conversationId)).to.deep.equal(['c1', 'c2']);
        expect(await takeRequests(broker, 'alice', DEVICE, 0)).to.deep.equal([]);
        expect((await takeRequests(broker, 'alice', 'device-other-2222', 0)).map(item => item.conversationId)).to.deep.equal(['c3']);
        // Another login's mailbox with the same device id is a different mailbox.
        broker.enqueue('alice', DEVICE, [request('c4')]);
        expect(await takeRequests(broker, 'bob', DEVICE, 0)).to.deep.equal([]);
    });

    it('holds the poll until something arrives (delivery), or for at most 25 s (timeout)', async () => {
        const broker = new TestBroker();
        const waiting = takeRequests(broker, 'alice', DEVICE, 25);
        expect(broker.timers[0].ms).to.equal(25_000);
        broker.enqueue('alice', DEVICE, [request('c1')]);
        expect((await waiting).map(item => item.conversationId)).to.deep.equal(['c1']);
        expect(broker.timers[0].cancelled).to.equal(true);

        const idle = takeRequests(broker, 'alice', DEVICE, 1000);
        expect(broker.timers[1].ms, 'never longer than 25 s').to.equal(25_000);
        broker.timers[1].job();
        expect(await idle).to.deep.equal([]);
    });

    it('lets a newer poll replace the older one, and drops requests nobody collected in 2 minutes', async () => {
        const broker = new TestBroker();
        const older = takeRequests(broker, 'alice', DEVICE, 25);
        const newer = takeRequests(broker, 'alice', DEVICE, 25);
        expect(await older).to.deep.equal([]);
        broker.enqueue('alice', DEVICE, [request('c1')]);
        expect((await newer).map(item => item.conversationId)).to.deep.equal(['c1']);
        broker.enqueue('alice', DEVICE, [request('stale', T0)]);
        broker.clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1;
        expect(await takeRequests(broker, 'alice', DEVICE, 0)).to.deep.equal([]);
    });

    it('purges what expired in every mailbox when something is queued, so a device that never polls again holds nothing forever', async () => {
        class Peeking extends TestBroker {
            get queued(): number {
                return this.queues.size;
            }
        }
        const broker = new Peeking();
        broker.enqueue('alice', 'device-aaaa-1111', [request('old', T0)]);
        broker.enqueue('alice', 'device-bbbb-2222', [request('older', T0)]);
        expect(broker.queued).to.equal(2);
        broker.clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1;
        broker.enqueue('bob', 'device-cccc-3333', [request('new', broker.clock)]);
        expect(broker.queued).to.equal(1);
        expect(await takeRequests(broker, 'alice', 'device-aaaa-1111', 0)).to.deep.equal([]);
    });

    it('forgets every device of a login at once', async () => {
        const broker = new TestBroker();
        broker.enqueue('alice', 'device-aaaa-1111', [request('c1')]);
        broker.enqueue('alice', 'device-bbbb-2222', [request('c2')]);
        broker.enqueue('bob', 'device-cccc-3333', [request('c3')]);
        const waiting = takeRequests(broker, 'alice', 'device-dddd-4444', 25);
        broker.forgetAll('alice');
        expect(await waiting).to.deep.equal([]);
        expect(await takeRequests(broker, 'alice', 'device-aaaa-1111', 0)).to.deep.equal([]);
        expect((await takeRequests(broker, 'bob', 'device-cccc-3333', 0)).map(item => item.conversationId)).to.deep.equal(['c3']);
    });

    it('forgets an unlinked device\'s queue and poll', async () => {
        const broker = new TestBroker();
        broker.enqueue('alice', DEVICE, [request('c1')]);
        broker.forget('alice', DEVICE);
        expect(await takeRequests(broker, 'alice', DEVICE, 0)).to.deep.equal([]);
        const waiting = takeRequests(broker, 'alice', DEVICE, 25);
        broker.forget('alice', DEVICE);
        expect(await waiting).to.deep.equal([]);
    });
});

describe('Move to a device: the cloud side (families, pull, acknowledgement, timeout)', function (): void {
    this.timeout(60_000);
    let repos: QaapHandoffSpecRepos;
    let store: FakeHandoffStore;
    let service: QaapHandoffConversationService;
    let clock: number;
    const worktreeOf = new Map<string, string>();

    /** A cloud-born conversation whose working tree is its own git worktree of the (GitHub-remoted) repository. */
    function bornInCloud(id: string, overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
        const cwd = path.join(repos.root, `wt-${id}`);
        git(repos.local, 'worktree', 'add', '-q', '-b', `cloud/${id}`, cwd, 'HEAD');
        worktreeOf.set(id, cwd);
        const conversation = sampleConversation(cwd, { id, title: `Task ${id}`, ...overrides });
        store.upsertHandoffConversation(conversation);
        return conversation;
    }

    beforeEach(() => {
        repos = createHandoffSpecRepos('qaap-handoff-device-');
        store = new FakeHandoffStore();
        clock = T0;
        worktreeOf.clear();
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

    describe('send to device', () => {
        it('moves the whole family together: running members are cancelled, every member waits for the desktop, read-only meanwhile', async () => {
            bornInCloud('root', { messages: [{ id: 'u1', role: 'user', content: 'plan', createdAt: 1 }] });
            bornInCloud('child-a', { parentConversationId: 'root', createdAt: 2 });
            bornInCloud('child-b', { parentConversationId: 'root', createdAt: 3, status: 'streaming' });
            bornInCloud('side-chat');
            store.conversations.set('side-chat', { ...store.get('side-chat')!, sideChatParentId: 'root' } as QaapAgentConversation);
            store.activeTasks.set('child-b', ['task-1']);

            // Tapping the pill on a child moves the family of its root. The root's last message is a user message nobody
            // answered, so it continues on the desktop too (not only the running child).
            const result = await service.sendToDevice(ALICE, 'child-a', { deviceId: DEVICE });
            expect(result.conversationIds).to.deep.equal(['root', 'child-a', 'child-b']);
            expect(result.requests.map(request => [request.conversationId, request.kind, request.continuation, request.rootConversationId]))
                .to.deep.equal([['root', 'pull', true, 'root'], ['child-a', 'pull', false, 'root'], ['child-b', 'pull', true, 'root']]);
            expect(new Set(result.requests.map(request => request.requestId)).size).to.equal(3);
            expect(store.cancelled).to.deep.equal(['child-b']);
            for (const id of ['root', 'child-a', 'child-b']) {
                const pending = store.get(id)!.handoff!.pendingDevice!;
                expect(pending, id).to.include({ deviceId: DEVICE, rootConversationId: 'root', cloudBorn: true });
                expect(() => assertQaapConversationWritableHere(store.get(id)!, 'cloud'), id).to.throw(/moving to your computer/);
            }
            // The side chat and strangers are untouched.
            expect(store.get('side-chat')!.handoff).to.equal(undefined);
        });

        it('continues every running helper on the desktop although stopping the root cascades the Stop to them first', async () => {
            // The real store cascades a Stop of the root to its delegated helpers (E2E 3, 20 Dec: both helpers were running a
            // 90 s loop, had already answered once, and were read as idle after the root's Stop, so only the root continued).
            const answered = (id: string): QaapAgentConversation['messages'] => [
                { id: `${id}-u`, role: 'user', content: 'loop', createdAt: 1 }, { id: `${id}-a`, role: 'agent', content: 'running the loop', createdAt: 2 }];
            bornInCloud('root', { status: 'streaming', messages: answered('root') });
            bornInCloud('child-a', { parentConversationId: 'root', createdAt: 2, status: 'streaming', messages: answered('child-a') });
            bornInCloud('child-b', { parentConversationId: 'root', createdAt: 3, status: 'streaming', messages: answered('child-b') });
            for (const id of ['root', 'child-a', 'child-b']) {
                store.activeTasks.set(id, [`task-${id}`]);
            }
            const original = store.cancel.bind(store);
            store.cancel = (id: string) => {
                const result = original(id);
                if (id === 'root') {
                    original('child-a');
                    original('child-b');
                }
                return result;
            };
            const result = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            expect(result.requests.map(request => [request.conversationId, request.continuation]))
                .to.deep.equal([['root', true], ['child-a', true], ['child-b', true]]);
            expect(result.requests.every(request => store.get(request.conversationId)!.handoff!.pendingDevice!.continuation)).to.equal(true);
        });

        it('is all or nothing: one member that cannot move stops everything, naming it, before anything changes', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root' });
            bornInCloud('child-b', { parentConversationId: 'root', status: 'streaming', title: 'Broken child' });
            store.activeTasks.set('child-b', ['task-1']);
            // child-b's repository has no GitHub remote: the move would be refused for it.
            git(worktreeOf.get('child-b')!, 'remote', 'add', 'extra', 'https://gitlab.com/octo/repo.git');
            git(repos.local, 'remote', 'set-url', 'origin', 'https://gitlab.com/octo/repo.git');
            await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE }), 'family_ineligible');
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(store.get(id)!.handoff, id).to.equal(undefined);
            }
            expect(store.cancelled).to.deep.equal([]);
        });

        it('names the member that cannot move', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root', title: 'Docs task', handoff: { state: 'local', epoch: 2, returnedAt: 1 } });
            try {
                await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
                expect.fail('expected a refusal');
            } catch (error) {
                expect((error as QaapHandoffError).code).to.equal('family_ineligible');
                expect((error as QaapHandoffError).message).to.contain('Docs task');
            }
        });

        it('puts every member back when it fails half-way', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root', status: 'streaming' });
            bornInCloud('child-b', { parentConversationId: 'root', status: 'streaming' });
            store.activeTasks.set('child-a', ['t1']);
            store.activeTasks.set('child-b', ['t2']);
            const original = store.cancel.bind(store);
            store.cancel = (id: string) => {
                if (id === 'child-b') {
                    throw new Error('cannot stop it');
                }
                return original(id);
            };
            await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE }).then(() => expect.fail('expected a failure'), () => undefined);
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(store.get(id)!.handoff?.pendingDevice, id).to.equal(undefined);
            }
        });

        it('only moves the owner\'s own conversations, for a well-formed device id', async () => {
            bornInCloud('root');
            await expectCode(service.sendToDevice(BOB, 'root', { deviceId: DEVICE }), 'not_found');
            await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: '../x' }), 'bad_request');
            await expectCode(service.sendToDevice(ALICE, 'nope', { deviceId: DEVICE }), 'not_found');
            await expectCode(service.sendToDevice(ALICE, '../etc', { deviceId: DEVICE }), 'not_found');
            expect(store.get('root')!.handoff).to.equal(undefined);
            // A second tap while the first is pending is refused (no double move).
            await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE }), 'family_ineligible');
        });

        describe('a first message for a new task on the computer (start)', () => {
            function expectUntouched(id: string, messagesBefore: readonly string[]): void {
                expect(store.get(id)!.messages.map(message => message.content), id).to.deep.equal(messagesBefore);
                expect(store.get(id)!.handoff, id).to.equal(undefined);
                expect(store.posted).to.deep.equal([]);
            }

            it('is appended as a user message, starts no turn here, and the request says it is the first turn', async () => {
                bornInCloud('root', { messages: [] });
                const result = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: '  Build the login page  ' } });
                const conv = store.get('root')!;
                expect(conv.messages.map(message => [message.role, message.content])).to.deep.equal([['user', 'Build the login page']]);
                // The desktop runs the turn: nothing is posted or started on the cloud.
                expect(store.posted).to.deep.equal([]);
                expect(store.cancelled).to.deep.equal([]);
                expect(result.requests).to.have.length(1);
                expect(result.requests[0]).to.include({ conversationId: 'root', firstTurn: true, continuation: true });
                expect(conv.handoff!.pendingDevice).to.include({ deviceId: DEVICE, firstTurn: true });
            });

            it('is refused as a bad request, changing nothing, when the conversation already has messages', async () => {
                bornInCloud('root');
                const before = store.get('root')!.messages.map(message => message.content);
                await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'hello' } }), 'bad_request');
                expectUntouched('root', before);
            });

            it('is refused as a bad request, changing nothing, when the family has more than one member', async () => {
                bornInCloud('root', { messages: [] });
                bornInCloud('child-a', { parentConversationId: 'root', messages: [], createdAt: 2 });
                await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'hello' } }), 'bad_request');
                expectUntouched('root', []);
                expect(store.get('child-a')!.messages).to.deep.equal([]);
                expect(store.get('child-a')!.handoff).to.equal(undefined);
            });

            it('is refused as a bad request, changing nothing, when the message is empty or only spaces', async () => {
                bornInCloud('root', { messages: [] });
                for (const message of ['', '   ']) {
                    await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message } }), 'bad_request');
                    expectUntouched('root', []);
                }
            });

            it('is refused as a bad request, changing nothing, when its UTF-8 request body is over the protocol maximum', async () => {
                bornInCloud('root', { messages: [] });
                // 31,000 CJK characters are 93,000 bytes of JSON: under the old character count, over the byte limit.
                const message = '中'.repeat(31_000);
                await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message } }), 'bad_request');
                expectUntouched('root', []);
            });

            it('accepts a multi-byte message whose request body is within the protocol maximum', async () => {
                bornInCloud('root', { messages: [] });
                // 29,000 CJK characters are 87,000 bytes; with the device id the body stays under 90,000 bytes.
                const result = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: '中'.repeat(29_000) } });
                expect(result.requests.length).to.be.greaterThan(0);
            });

            it('without a start, the requests carry no first-turn flag at all', async () => {
                bornInCloud('root', { messages: [] });
                const result = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
                expect(result.requests[0]).to.not.have.property('firstTurn');
                expect(store.get('root')!.handoff!.pendingDevice).to.not.have.property('firstTurn');
            });

            it('removes the appended message again when a later step throws', async () => {
                bornInCloud('root', { messages: [] });
                // setHandoff runs after the message is appended, for each member: failing it simulates a later step.
                const internals = service as unknown as { setHandoff: () => never };
                const original = internals.setHandoff;
                internals.setHandoff = () => {
                    throw new Error('the store refused the write');
                };
                try {
                    await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'Build it' } })
                        .then(() => expect.fail('expected a failure'), (error: Error) => expect(error.message).to.equal('the store refused the write'));
                } finally {
                    internals.setHandoff = original;
                }
                expect(store.get('root')!.messages).to.deep.equal([]);
                expect(store.get('root')!.handoff).to.equal(undefined);
                expect(store.posted).to.deep.equal([]);
            });
        });
    });

    describe('pull of a conversation born in the cloud', () => {
        async function pending(id = 'root'): Promise<string> {
            bornInCloud(id);
            const { requests } = await service.sendToDevice(ALICE, id, { deviceId: DEVICE });
            return requests[0].requestId;
        }

        it('hands the desktop a snapshot, the conversation document and the family link, only for the right request and device', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root' });
            const { requests } = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            const child = requests.find(request => request.conversationId === 'child-a')!;
            const frame = await service.pullConversation(ALICE, 'child-a', { requestId: child.requestId }, DEVICE);
            expect(frame.header).to.include({ requestId: child.requestId, kind: 'pull', rootConversationId: 'root', epoch: 0 });
            expect(frame.header.conversation.id).to.equal('child-a');
            expect(frame.header.conversation.parentConversationId).to.equal('root');
            expect(frame.header.manifest.repoIdentity).to.equal('github:octo/repo');
            expect(frame.bundle.length).to.be.greaterThan(-1);
            // It can be asked again (a lost answer), and it round-trips through the framing.
            const again = await service.pullConversation(ALICE, 'child-a', { requestId: child.requestId }, DEVICE);
            expect(again.header.manifest.snapshotSha).to.equal(frame.header.manifest.snapshotSha);
            expect(decodeQaapHandoffFrame).to.be.a('function');

            await expectCode(service.pullConversation(ALICE, 'child-a', { requestId: 'wrong-request' }, DEVICE), 'stale_epoch');
            await expectCode(service.pullConversation(ALICE, 'child-a', { requestId: child.requestId }, 'device-other-2222'), 'stale_epoch');
            await expectCode(service.pullConversation(ALICE, 'child-a', { requestId: child.requestId }, undefined), 'stale_epoch');
            await expectCode(service.pullConversation(BOB, 'child-a', { requestId: child.requestId }, DEVICE), 'not_found');
        });

        it('finishes with the desktop\'s OK: the lease goes to the desktop at epoch + 1, replayed safely', async () => {
            const requestId = await pending();
            const lease = service.deviceAck(ALICE, 'root', { requestId, ok: true }, DEVICE);
            expect(lease).to.include({ state: 'local', epoch: 1 });
            const handoff = store.get('root')!.handoff!;
            expect(handoff).to.include({ state: 'local', epoch: 1 });
            expect(handoff.movedToDevice).to.deep.include({ deviceId: DEVICE, at: T0 });
            expect(handoff).to.not.have.property('pendingDevice');
            expect(() => assertQaapConversationWritableHere(store.get('root')!, 'cloud')).to.throw(/went back to the desktop/);
            expect(service.deviceAck(ALICE, 'root', { requestId, ok: true }, DEVICE)).to.include({ state: 'local', epoch: 1 });
        });

        it('puts the conversation back when the desktop reports an error, and tells the phone once', async () => {
            const requestId = await pending();
            service.deviceAck(ALICE, 'root', { requestId, ok: false, error: 'clone failed' }, DEVICE);
            const handoff = store.get('root')!.handoff!;
            expect(handoff).to.not.have.property('pendingDevice');
            expect(handoff.deviceFailure).to.deep.equal({ at: T0, deviceId: DEVICE, reason: 'error' });
            expect(handoff.state).to.equal('cloud');
            expect(() => assertQaapConversationWritableHere(store.get('root')!, 'cloud')).to.not.throw();
        });

        it('refuses acknowledgements from another device or for another request', async () => {
            const requestId = await pending();
            expect(() => service.deviceAck(ALICE, 'root', { requestId, ok: true }, 'device-other-2222')).to.throw();
            expect(() => service.deviceAck(ALICE, 'root', { requestId: 'nope', ok: true }, DEVICE)).to.throw();
            expect(() => service.deviceAck(BOB, 'root', { requestId, ok: true }, DEVICE)).to.throw();
            expect(() => service.deviceAck(ALICE, 'root', { ok: true }, DEVICE)).to.throw();
            expect(store.get('root')!.handoff!.pendingDevice?.requestId).to.equal(requestId);
        });
    });

    describe('a conversation that came from the desktop', () => {
        it('is returned through the normal export, which clears the request and records where it went', async () => {
            const conv = sampleConversation(repos.local, { id: 'conv-123' });
            const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, repos.local, conv.id);
            const header: QaapHandoffImportHeader = {
                clientRequestId: 'request-0001', epoch: 1, manifest, localPath: repos.local,
                conversation: { id: conv.id, title: conv.title, agentId: conv.agentId, createdAt: conv.createdAt, messages: conv.messages as never },
            };
            await service.importConversation(ALICE, header, bundle, DEVICE);
            const { requests } = await service.sendToDevice(ALICE, 'conv-123', { deviceId: DEVICE });
            expect(requests[0]).to.include({ kind: 'return', conversationId: 'conv-123' });
            await expectCode(service.exportConversation(BOB, 'conv-123', { clientRequestId: 'export-0001', epoch: 1, haveSha: manifest.snapshotSha }, DEVICE), 'not_found');
            // Another desktop's token (or none) cannot take it while it waits for this one.
            await expectCode(service.exportConversation(ALICE, 'conv-123', { clientRequestId: 'export-0002', epoch: 1, haveSha: manifest.snapshotSha }, 'device-other-2222'), 'stale_epoch');
            await expectCode(service.exportConversation(ALICE, 'conv-123', { clientRequestId: 'export-0002', epoch: 1, haveSha: manifest.snapshotSha }), 'stale_epoch');
            expect(store.get('conv-123')!.handoff).to.include({ state: 'cloud' });
            const frame = await service.exportConversation(ALICE, 'conv-123', { clientRequestId: 'export-0001', epoch: 1, haveSha: manifest.snapshotSha }, DEVICE);
            expect(frame.header.lease).to.include({ state: 'local', epoch: 2 });
            const handoff = store.get('conv-123')!.handoff!;
            expect(handoff).to.not.have.property('pendingDevice');
            expect(handoff.movedToDevice).to.deep.include({ deviceId: DEVICE });
            // The desktop's OK afterwards is a harmless replay.
            expect(service.deviceAck(ALICE, 'conv-123', { requestId: requests[0].requestId, ok: true }, DEVICE)).to.include({ state: 'local', epoch: 2 });
        });
    });

    describe('a conversation that came from one desktop, moved to another', () => {
        async function importedFrom(deviceId: string): Promise<void> {
            const conv = sampleConversation(repos.local, { id: 'conv-123' });
            const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, repos.local, conv.id);
            const header: QaapHandoffImportHeader = {
                clientRequestId: 'request-0001', epoch: 1, manifest, localPath: repos.local,
                conversation: { id: conv.id, title: conv.title, agentId: conv.agentId, createdAt: conv.createdAt, messages: conv.messages as never },
            };
            await service.importConversation(ALICE, header, bundle, deviceId);
            // The cloud's clone of the spec has a bare-path origin; a real one points at GitHub.
            git(repos.cloud, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
        }

        it('is a pull (a snapshot of the cloud copy), not a return, for a desktop that never had it, and a return for the one it came from', async () => {
            await importedFrom('device-bbbb-2222');
            const toOther = await service.sendToDevice(ALICE, 'conv-123', { deviceId: DEVICE });
            expect(toOther.requests[0]).to.include({ kind: 'pull' });
            const frame = await service.pullConversation(ALICE, 'conv-123', { requestId: toOther.requests[0].requestId }, DEVICE);
            expect(frame.header).to.include({ kind: 'pull', epoch: 1 });
            expect(frame.header.localPath, 'no cloud path leaks to the desktop').to.equal(undefined);
            // It still cannot be exported by the wrong desktop, and a pull is never an export.
            await expectCode(service.exportConversation(ALICE, 'conv-123', { clientRequestId: 'export-0009', epoch: 1, haveSha: frame.header.manifest.snapshotSha }, DEVICE), 'stale_epoch');
            service.deviceAck(ALICE, 'conv-123', { requestId: toOther.requests[0].requestId, ok: false }, DEVICE);

            const toOrigin = await service.sendToDevice(ALICE, 'conv-123', { deviceId: 'device-bbbb-2222' });
            expect(toOrigin.requests[0]).to.include({ kind: 'return' });
        });

        it('keeps the origin through an automatic handoff: a mirror and its promotion remember the desktop that sent it', async () => {
            const sent = await (async () => {
                const conv = sampleConversation(repos.local, { id: 'conv-mir' });
                const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, repos.local, conv.id);
                return { header: { clientRequestId: 'mirror-0001', epoch: 0, manifest, conversation: { id: conv.id, title: conv.title, agentId: conv.agentId, createdAt: conv.createdAt, messages: conv.messages as never } }, bundle };
            })();
            await service.mirrorConversation(ALICE, sent.header, sent.bundle, 'device-bbbb-2222');
            expect(store.get('conv-mir')!.handoff!.originDeviceId).to.equal('device-bbbb-2222');
            await service.activate(ALICE, 'conv-mir', { clientRequestId: 'activate-0001', epoch: 0 });
            expect(store.get('conv-mir')!.handoff).to.include({ state: 'cloud', originDeviceId: 'device-bbbb-2222' });
        });
    });

    describe('a task family that is too big', () => {
        it('is refused as a whole: it never moves as a silent subset', async () => {
            bornInCloud('root');
            for (let index = 0; index < 24; index++) {
                store.upsertHandoffConversation(sampleConversation(worktreeOf.get('root')!, { id: `child-${index}`, parentConversationId: 'root', createdAt: index + 1 }));
            }
            const ids = collectQaapFamilyIds([...store.conversations.values()], 'root');
            expect(ids).to.have.length(25);
            await expectCode(service.sendToDevice(ALICE, 'root', { deviceId: DEVICE }), 'family_ineligible');
            for (const id of ids) {
                expect(store.get(id)!.handoff, id).to.equal(undefined);
            }
            expect(store.cancelled).to.deep.equal([]);
            expect(isQaapFamilyTooLarge(ids)).to.equal(true);
            expect(isQaapFamilyTooLarge(ids.slice(0, 24))).to.equal(false);
        });
    });

    describe('the desktop keeps the request open while it works', () => {
        it('renews the window of the whole family from each claim, and only for the right device and request', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root' });
            const { requests } = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            const rootRequest = requests[0];
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS - 1_000;
            service.claimDeviceRequest(ALICE, 'root', { requestId: rootRequest.requestId }, DEVICE);
            // The family waits as long as its most recently claimed member: nothing is restored 2 minutes after the first request.
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 5_000;
            expect(service.sweepPendingDevices(clock)).to.deep.equal([]);
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS - 1_000 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS;
            expect(service.sweepPendingDevices(clock).sort()).to.deep.equal(['child-a', 'root']);
            for (const id of ['root', 'child-a']) {
                expect(store.get(id)!.handoff!.deviceFailure, id).to.deep.include({ reason: 'timeout' });
            }
        });

        it('refuses a claim from another device, for another request, or from someone else', async () => {
            bornInCloud('root');
            const { requests } = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            const requestId = requests[0].requestId;
            expect(() => service.claimDeviceRequest(ALICE, 'root', { requestId }, 'device-other-2222')).to.throw();
            expect(() => service.claimDeviceRequest(ALICE, 'root', { requestId }, undefined)).to.throw();
            expect(() => service.claimDeviceRequest(ALICE, 'root', { requestId: 'nope' }, DEVICE)).to.throw();
            expect(() => service.claimDeviceRequest(BOB, 'root', { requestId }, DEVICE)).to.throw();
            expect(store.get('root')!.handoff!.pendingDevice!.claimedAt).to.equal(undefined);
        });

        it('restores the family as a unit: a member that was never claimed does not get restored alone', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root' });
            const { requests } = await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS - 1;
            service.claimDeviceRequest(ALICE, 'child-a', { requestId: requests[1].requestId }, DEVICE);
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 10;
            // The root's own window ended, the child's has not: neither is restored.
            expect(service.sweepPendingDevices(clock)).to.deep.equal([]);
            expect(store.get('root')!.handoff!.pendingDevice).to.not.equal(undefined);
        });
    });

    describe('when the desktop does not answer', () => {
        it('restores every waiting member after 2 minutes, flags the failure for the phone and does not resume the cancelled turn', async () => {
            bornInCloud('root');
            bornInCloud('child-a', { parentConversationId: 'root', status: 'streaming' });
            store.activeTasks.set('child-a', ['t1']);
            await service.sendToDevice(ALICE, 'root', { deviceId: DEVICE });
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS - 1;
            expect(service.sweepPendingDevices(clock)).to.deep.equal([]);
            clock = T0 + QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS;
            expect(service.sweepPendingDevices(clock).sort()).to.deep.equal(['child-a', 'root']);
            for (const id of ['root', 'child-a']) {
                const handoff = store.get(id)!.handoff!;
                expect(handoff, id).to.not.have.property('pendingDevice');
                expect(handoff.deviceFailure, id).to.deep.equal({ at: clock, deviceId: DEVICE, reason: 'timeout' });
                expect(() => assertQaapConversationWritableHere(store.get(id)!, 'cloud'), id).to.not.throw();
            }
            expect(store.get('child-a')!.status).to.equal('idle');
            expect(store.posted).to.deep.equal([]);
            expect(service.sweepPendingDevices(clock + 1000)).to.deep.equal([]);
        });
    });
});
