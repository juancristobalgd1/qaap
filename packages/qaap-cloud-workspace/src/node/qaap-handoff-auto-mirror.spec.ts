// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import {
    isQaapHandoffMirror,
    QAAP_HANDOFF_MAX_ARMED_TTL_MS,
    QAAP_HANDOFF_MIN_ARMED_TTL_MS,
    type QaapHandoffMirrorHeader,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { createQaapHandoffSnapshot, QaapHandoffError, qaapLocalHandoffGit } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import type { QaapAgentConversation, QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { assertQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { QAAP_HANDOFF_ARMED_SWEEP_INTERVAL_MS, QaapHandoffConversationService, type QaapHandoffCaller } from './qaap-handoff-conversation-service';
import {
    createHandoffSpecRepos,
    FakeHandoffStore,
    FakeWorktrees,
    git,
    sampleConversation,
    writeFile,
    type QaapHandoffSpecRepos,
} from './test/qaap-handoff-fakes';

const ALICE: QaapHandoffCaller = {
    kind: 'authenticated', userLogin: 'alice', sessionId: 'tenant-backend:alice',
    session: { accessToken: 'gh-token', user: { provider: 'github', login: 'alice', name: 'Alice' } },
};
const BOB: QaapHandoffCaller = { ...ALICE, userLogin: 'bob', session: { ...ALICE.session, user: { ...ALICE.session.user, login: 'bob' } } };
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

describe('Automatic cloud handoff: mirror, heartbeat, activate and sweep (cloud side)', function (): void {
    this.timeout(60_000);
    let repos: QaapHandoffSpecRepos;
    let store: FakeHandoffStore;
    let worktrees: FakeWorktrees;
    let service: QaapHandoffConversationService;
    let clock: number;
    let pushes: string[];

    beforeEach(() => {
        repos = createHandoffSpecRepos('qaap-handoff-auto-');
        store = new FakeHandoffStore();
        worktrees = new FakeWorktrees(repos.root);
        clock = T0;
        pushes = [];
        const raw = new QaapHandoffConversationService() as unknown as Record<string, unknown>;
        raw.store = store;
        raw.worktrees = worktrees;
        raw.auth = {
            resolveOwnedRepositoryCwd: (_ctx: unknown, repo: string) => repo === 'github:octo/repo' ? { kind: 'ok', cwd: repos.cloud } : { kind: 'denied' },
            logSecurityEvent: () => undefined,
        };
        raw.webPush = { notify: async (input: { conversationId: string }) => { pushes.push(input.conversationId); } };
        raw.fetchBase = async () => { git(repos.cloud, 'fetch', '-q', repos.bare, '+refs/heads/main:refs/remotes/origin/main'); };
        raw.now = () => clock;
        service = raw as unknown as QaapHandoffConversationService;
    });

    afterEach(() => repos.cleanup());

    async function mirrorHeader(id = 'conv-123', epoch = 0, clientRequestId = 'mirror-0001', extra: { parentConversationId?: string; running?: boolean } = {}): Promise<{ header: QaapHandoffMirrorHeader; bundle: Buffer }> {
        const conv = sampleConversation(repos.local, { id });
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, repos.local, id);
        return {
            header: {
                clientRequestId, epoch, manifest, localPath: repos.local,
                conversation: { id, title: conv.title, agentId: conv.agentId, createdAt: conv.createdAt, messages: conv.messages as never, ...extra },
            },
            bundle,
        };
    }

    async function mirror(id = 'conv-123', epoch = 0, clientRequestId = 'mirror-0001', extra: { parentConversationId?: string; running?: boolean } = {}): Promise<{ header: QaapHandoffMirrorHeader; bundle: Buffer }> {
        const sent = await mirrorHeader(id, epoch, clientRequestId, extra);
        await service.mirrorConversation(ALICE, sent.header, sent.bundle);
        return sent;
    }

    describe('mirror', () => {
        it('stores a snapshot without taking the lease: local state, no worktree, read-only, refs only', async () => {
            writeFile(repos.local, 'src/app.ts', 'export const app = 2;\n');
            writeFile(repos.local, '.env', 'TOKEN=secret\n');
            const { header, bundle } = await mirrorHeader();
            const result = await service.mirrorConversation(ALICE, header, bundle);
            expect(result.lease).to.include({ conversationId: 'conv-123', state: 'local', epoch: 0, busy: false, mirror: true });
            expect(result.replayed).to.equal(undefined);
            const stored = store.get('conv-123')!;
            expect(isQaapHandoffMirror(stored.handoff)).to.equal(true);
            expect(stored.handoff).to.include({ state: 'local', epoch: 0, mirrorSha: header.manifest.snapshotSha, clientRequestId: 'mirror-0001' });
            expect(stored.handoff!.mirrorAt).to.be.a('number');
            expect(stored.cwd).to.equal(repos.cloud);
            expect(stored.parallelBaseCwd).to.equal(undefined);
            expect(worktrees.count).to.equal(0);
            expect(stored.ownerLogin).to.equal('alice');
            // No "moved" notice row yet, and the secret never travelled.
            expect(stored.messages).to.have.length(2);
            expect(stored.messages[1].traceEvents).to.equal(undefined);
            expect(header.manifest.excluded).to.deep.equal(['.env']);
            expect(git(repos.cloud, 'rev-parse', 'refs/qaap/handoff/conv-123/mirror')).to.equal(header.manifest.snapshotSha);
            // Read-only on the cloud.
            expect(() => assertQaapConversationWritableHere(stored, 'cloud')).to.throw(/went back to the desktop/);
        });

        it('is idempotent by clientRequestId and a newer mirror replaces the snapshot but keeps the armed state', async () => {
            const first = await mirrorHeader();
            await service.mirrorConversation(ALICE, first.header, first.bundle);
            const replay = await service.mirrorConversation(ALICE, first.header, first.bundle);
            expect(replay.replayed).to.equal(true);
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            writeFile(repos.local, 'src/app.ts', 'export const app = 3;\n');
            const second = await mirrorHeader('conv-123', 0, 'mirror-0002');
            expect(second.header.manifest.snapshotSha).to.not.equal(first.header.manifest.snapshotSha);
            await service.mirrorConversation(ALICE, second.header, second.bundle);
            const stored = store.get('conv-123')!;
            expect(stored.handoff).to.include({ mirrorSha: second.header.manifest.snapshotSha, clientRequestId: 'mirror-0002', armedUntil: T0 + 60_000 });
            expect(git(repos.cloud, 'rev-parse', 'refs/qaap/handoff/conv-123/mirror')).to.equal(second.header.manifest.snapshotSha);
            expect(worktrees.count).to.equal(0);
        });

        it('rejects with stale_epoch when the cloud owns the conversation or holds a newer epoch, and checks the owner', async () => {
            await mirror('conv-123', 2);
            const older = await mirrorHeader('conv-123', 1, 'mirror-0002');
            await expectCode(service.mirrorConversation(ALICE, older.header, older.bundle), 'stale_epoch');
            const stranger = await mirrorHeader('conv-123', 2, 'mirror-0003');
            await expectCode(service.mirrorConversation(BOB, stranger.header, stranger.bundle), 'not_owner');

            // A conversation that lives in the cloud (an earlier import or a promotion) is never overwritten by a mirror.
            store.updateHandoffConversation('conv-123', conv => ({ ...conv, handoff: { ...conv.handoff!, state: 'cloud', mirrorAt: undefined, mirrorSha: undefined } }));
            const again = await mirrorHeader('conv-123', 2, 'mirror-0004');
            await expectCode(service.mirrorConversation(ALICE, again.header, again.bundle), 'stale_epoch');

            // A cloud conversation that never moved is somebody else's id, not a lease.
            store.upsertHandoffConversation(sampleConversation(repos.cloud, { id: 'conv-plain' }));
            const clash = await mirrorHeader('conv-plain', 0, 'mirror-0005');
            await expectCode(service.mirrorConversation(ALICE, clash.header, clash.bundle), 'conflict');
            await expectCode(service.mirrorConversation(ALICE, { ...clash.header, clientRequestId: 'x' }, clash.bundle), 'bad_request');
        });

        it('mirrors again after a returned trip, removing the old returned worktree first', async () => {
            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            const activated = await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            const oldWorktree = activated.cloudPath;
            expect(fs.existsSync(oldWorktree)).to.equal(true);
            // Pretend the conversation came back to the desktop (export) at epoch 2.
            store.updateHandoffConversation('conv-123', conv => ({ ...conv, status: 'idle', handoff: { ...conv.handoff!, state: 'local', epoch: 2, returnedAt: T0 } }));
            store.activeTasks.clear();
            const next = await mirrorHeader('conv-123', 2, 'mirror-0009');
            await service.mirrorConversation(ALICE, next.header, next.bundle);
            expect(fs.existsSync(oldWorktree)).to.equal(false);
            expect(isQaapHandoffMirror(store.get('conv-123')!.handoff)).to.equal(true);
            expect(store.get('conv-123')!.handoff!.epoch).to.equal(2);
        });
    });

    describe('mirror of a task moved to the computer from the phone', () => {
        it('keeps movedToDevice through a mirror, so the phone keeps showing the task it started on the computer', async () => {
            await mirror('conv-moved', 0, 'mirror-m001');
            // The desktop acknowledged the move: the cloud copy holds the marker, its mirror fields gone (see deviceAck).
            store.updateHandoffConversation('conv-moved', conv => ({
                ...conv, handoff: { state: 'local', epoch: 1, sweptAt: T0, lastSyncAt: T0, returnedAt: T0, movedToDevice: { deviceId: 'dev-1', at: T0 } },
            }));
            await mirror('conv-moved', 1, 'mirror-m002');
            const handoff = store.get('conv-moved')!.handoff!;
            expect(handoff.movedToDevice).to.deep.equal({ deviceId: 'dev-1', at: T0 });
            expect(isQaapHandoffMirror(handoff)).to.equal(true);
            expect(handoff.mirrorAt).to.be.a('number');
        });
    });

    describe('promotion and automatic return of a task on the computer', () => {
        it('a promotion keeps movedToDevice and drops the live view; the automatic return keeps movedToDevice', async () => {
            const sent = await mirror('conv-123', 0, 'mirror-0001');
            store.updateHandoffConversation('conv-123', conv => ({
                ...conv, handoff: { ...conv.handoff!, movedToDevice: { deviceId: 'dev-1', at: T0 }, live: { running: false, title: 'Fix', updatedAt: T0, seq: 4, at: T0 } },
            }));
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            clock += 1_000;
            await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            const promoted = store.get('conv-123')!.handoff!;
            expect(promoted).to.include({ state: 'cloud', epoch: 1 });
            expect(promoted.movedToDevice).to.deep.equal({ deviceId: 'dev-1', at: T0 });
            expect(promoted).to.not.have.property('live');
            const frame = await service.exportConversation(ALICE, 'conv-123', { clientRequestId: 'export-0001', epoch: 1, haveSha: sent.header.manifest.snapshotSha });
            expect(frame.header.lease).to.include({ state: 'local', epoch: 2 });
            expect(store.get('conv-123')!.handoff!.movedToDevice).to.deep.equal({ deviceId: 'dev-1', at: T0 });
        });
    });

    describe('mirror racing a heartbeat', () => {
        it('keeps a disarm or heartbeat that landed while the mirror was being stored, and aborts if the lease moved', async () => {
            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            const raw = service as unknown as { resolveRepository: (...args: unknown[]) => Promise<string> };
            const original = raw.resolveRepository.bind(service);
            raw.resolveRepository = async (...args: unknown[]) => {
                const repo = await original(...args);
                service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: false });
                return repo;
            };
            const next = await mirrorHeader('conv-123', 0, 'mirror-0002');
            await service.mirrorConversation(ALICE, next.header, next.bundle);
            const handoff = store.get('conv-123')!.handoff!;
            expect(handoff.disarmedAt).to.equal(T0);
            expect(handoff).to.not.have.property('armedUntil');
            expect(await service.sweepArmedMirrors(T0 + 10 * 60_000)).to.deep.equal([]);

            raw.resolveRepository = async (...args: unknown[]) => {
                const repo = await original(...args);
                store.updateHandoffConversation('conv-123', conv => ({ ...conv, handoff: { state: 'cloud', epoch: 1 } }));
                return repo;
            };
            const third = await mirrorHeader('conv-123', 0, 'mirror-0003');
            await expectCode(service.mirrorConversation(ALICE, third.header, third.bundle), 'stale_epoch');
            expect(store.get('conv-123')!.handoff).to.deep.equal({ state: 'cloud', epoch: 1 });
        });
    });

    describe('heartbeat', () => {
        it('arms a mirror for the clamped TTL, disarms it, and ignores arming on a conversation the cloud owns', async () => {
            await mirror();
            const lease = service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            expect(lease).to.include({ state: 'local', mirror: true, armedUntil: T0 + 60_000, heartbeatAt: T0 });
            expect(store.get('conv-123')!.handoff!.armedUntil).to.equal(T0 + 60_000);
            clock += 5_000;
            expect(service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 1 }).armedUntil).to.equal(clock + QAAP_HANDOFF_MIN_ARMED_TTL_MS);
            expect(service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 10 * 60_000 }).armedUntil).to.equal(clock + QAAP_HANDOFF_MAX_ARMED_TTL_MS);
            expect(service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true }).armedUntil).to.equal(clock + 60_000);
            expect(service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: Number.NaN }).armedUntil).to.equal(clock + 60_000);
            // A plain heartbeat leaves the armed state alone; `armed: false` clears it.
            expect(service.heartbeat(ALICE, 'conv-123', { epoch: 0 }).armedUntil).to.equal(clock + 60_000);
            const disarmed = service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: false });
            expect(disarmed.armedUntil).to.equal(undefined);
            expect(store.get('conv-123')!.handoff).to.not.have.property('armedUntil');
            expect(isQaapHandoffMirror(store.get('conv-123')!.handoff)).to.equal(true);
            await expectCode(() => service.heartbeat(ALICE, 'conv-123', { epoch: 1, armed: true }), 'stale_epoch');
            await expectCode(() => service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: 'yes' }), 'bad_request');
            await expectCode(() => service.heartbeat(BOB, 'conv-123', { epoch: 0, armed: true }), 'not_found');

            // Arming a conversation the cloud already owns does nothing.
            store.updateHandoffConversation('conv-123', conv => ({ ...conv, handoff: { state: 'cloud', epoch: 0 } }));
            expect(service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true }).armedUntil).to.equal(undefined);
        });
    });

    describe('activate', () => {
        it('promotes the mirror: cloud lease at epoch + 1, auto marker, worktree from the snapshot, continuation turn and push', async () => {
            writeFile(repos.local, 'src/app.ts', 'export const app = 2;\n');
            writeFile(repos.local, 'notes.txt', 'draft\n');
            const { header } = await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            clock += 1_000;
            const result = await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            expect(result.replayed).to.equal(undefined);
            expect(result.started).to.equal(true);
            expect(result.lease).to.include({ state: 'cloud', epoch: 1, busy: false });
            expect(result.lease.auto).to.deep.equal({ reason: 'suspend', at: clock });
            const stored = store.get('conv-123')!;
            expect(stored.cwd).to.equal(result.cloudPath).and.to.not.equal(repos.cloud);
            expect(stored.parallelBaseCwd).to.equal(repos.cloud);
            expect(stored.worktreeBranch).to.equal('qaap/handoff/conv-123');
            expect(stored.handoff).to.include({ state: 'cloud', epoch: 1, baseSha: header.manifest.snapshotSha, clientRequestId: 'activate-0001' });
            expect(stored.handoff).to.not.have.any.keys('mirrorAt', 'mirrorSha', 'armedUntil');
            expect(isQaapHandoffMirror(stored.handoff)).to.equal(false);
            expect(() => assertQaapConversationWritableHere(stored, 'cloud')).to.not.throw();
            expect(fs.readFileSync(path.join(stored.cwd, 'src/app.ts'), 'utf8')).to.equal('export const app = 2;\n');
            expect(fs.readFileSync(path.join(stored.cwd, 'notes.txt'), 'utf8')).to.equal('draft\n');
            expect(git(stored.cwd, 'status', '--porcelain')).to.contain('src/app.ts');
            expect(stored.contextPreamble).to.contain(stored.cwd).and.to.not.contain(`${repos.cloud} `);
            const notice = stored.messages[1].traceEvents?.find(event => event.id.startsWith('notice-handoff-moved-'));
            expect(notice && 'message' in notice ? notice.message : '').to.match(/went to sleep/);
            expect(stored.handoff!.importedMessageCount).to.equal(stored.messages.length);
            expect(store.posted).to.have.length(1);
            expect(store.posted[0].content).to.match(/went to sleep/).and.to.match(/finish the task/);
            expect(pushes).to.deep.equal(['conv-123']);
            expect(git(repos.cloud, 'rev-parse', 'refs/qaap/handoff/conv-123/in')).to.equal(header.manifest.snapshotSha);
        });

        it('accepts a mirror that was never armed, but not one the desktop explicitly disarmed (a late activate cannot take it)', async () => {
            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: false });
            expect(store.get('conv-123')!.handoff!.disarmedAt).to.equal(T0);
            await expectCode(service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 }), 'stale_epoch');
            expect(isQaapHandoffMirror(store.get('conv-123')!.handoff)).to.equal(true);
            // Arming again (a new turn) clears the explicit disarm.
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 60_000 });
            expect(store.get('conv-123')!.handoff).to.not.have.property('disarmedAt');
            // A re-mirror keeps the disarm.
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: false });
            const again = await mirrorHeader('conv-123', 0, 'mirror-0002');
            await service.mirrorConversation(ALICE, again.header, again.bundle);
            expect(store.get('conv-123')!.handoff!.disarmedAt).to.equal(T0);
        });

        it('never promotes after the desktop got an OK for its disarm, even when the disarm lands mid-promotion', async () => {
            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 30_000 });
            clock = T0 + 31_000;
            const raw = service as unknown as { createHandoffWorktree: (...args: unknown[]) => Promise<unknown> };
            const original = raw.createHandoffWorktree.bind(service);
            let disarmed: unknown;
            raw.createHandoffWorktree = async (...args: unknown[]) => {
                const created = await original(...args);
                // The desktop woke up and disarmed while the cloud was still materializing the worktree.
                disarmed = service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: false });
                return created;
            };
            expect(await service.sweepArmedMirrors(clock)).to.deep.equal([]);
            expect(disarmed).to.include({ state: 'local', mirror: true });
            const stored = store.get('conv-123')!;
            expect(isQaapHandoffMirror(stored.handoff)).to.equal(true);
            expect(stored.handoff).to.not.have.property('armedUntil');
            expect(store.posted).to.deep.equal([]);
            expect(pushes).to.deep.equal([]);
            // The worktree that was being made is gone again, and later sweeps leave the disarmed mirror alone.
            expect(fs.readdirSync(repos.root).filter(name => name.includes('-wt'))).to.deep.equal([]);
            expect(await service.sweepArmedMirrors(clock + 60_000)).to.deep.equal([]);
        });

        it('promotes when the disarm lands only after the promotion committed: the desktop then hears stale_epoch', async () => {
            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 30_000 });
            clock = T0 + 31_000;
            expect(await service.sweepArmedMirrors(clock)).to.deep.equal(['conv-123']);
            await expectCode(() => service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: false }), 'stale_epoch');
            expect(store.get('conv-123')!.handoff).to.include({ state: 'cloud', epoch: 1 });
        });

        it('accepts a disarmed mirror at the same epoch', async () => {
            await mirror();
            const result = await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            expect(result.lease).to.include({ state: 'cloud', epoch: 1 });
        });

        it('is idempotent per epoch (same or different clientRequestId) and fences stale epochs and strangers', async () => {
            await mirror();
            const first = await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            const again = await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            const other = await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0002', epoch: 0 });
            for (const replay of [again, other]) {
                expect(replay.replayed).to.equal(true);
                expect(replay.cloudPath).to.equal(first.cloudPath);
                expect(replay.lease).to.include({ state: 'cloud', epoch: 1 });
            }
            expect(worktrees.count).to.equal(1);
            expect(store.posted).to.have.length(1);
            expect(pushes).to.have.length(1);
            await expectCode(service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0003', epoch: 5 }), 'stale_epoch');
            await expectCode(service.activate(BOB, 'conv-123', { clientRequestId: 'activate-0003', epoch: 0 }), 'not_found');
            await expectCode(service.activate(ALICE, 'conv-123', { epoch: 0 }), 'bad_request');
            await expectCode(service.activate(ALICE, 'conv-nope', { clientRequestId: 'activate-0003', epoch: 0 }), 'not_found');
        });

        it('refuses a copy that is not a mirror (a manual import, a returned conversation) and a wrong epoch', async () => {
            await mirror();
            await expectCode(service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 3 }), 'stale_epoch');
            store.updateHandoffConversation('conv-123', conv => ({ ...conv, handoff: { state: 'local', epoch: 0, returnedAt: T0 } }));
            await expectCode(service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0002', epoch: 0 }), 'stale_epoch');
            store.updateHandoffConversation('conv-123', conv => ({ ...conv, handoff: { state: 'cloud', epoch: 1 } }));
            await expectCode(service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0003', epoch: 0 }), 'stale_epoch');
        });

        it('keeps the mirror when the promotion fails, so a later attempt can succeed', async () => {
            await mirror();
            git(repos.cloud, 'update-ref', '-d', 'refs/qaap/handoff/conv-123/mirror');
            git(repos.cloud, 'gc', '--prune=now', '-q');
            // The snapshot objects are gone: nothing is promoted and the copy stays a mirror.
            let failed = false;
            try {
                await service.activate(ALICE, 'conv-123', { clientRequestId: 'activate-0001', epoch: 0 });
            } catch {
                failed = true;
            }
            expect(failed).to.equal(true);
            expect(isQaapHandoffMirror(store.get('conv-123')!.handoff)).to.equal(true);
            expect(store.posted).to.deep.equal([]);
        });
    });

    describe('task families', () => {
        async function family(): Promise<void> {
            await mirror('fam-root', 0, 'mirror-r001', { running: true });
            await mirror('fam-done', 0, 'mirror-d001', { parentConversationId: 'fam-root', running: false });
            await mirror('fam-run', 0, 'mirror-n001', { parentConversationId: 'fam-root', running: true });
            await mirror('fam-other', 0, 'mirror-o001', { running: true });
            for (const id of ['fam-root', 'fam-done', 'fam-run', 'fam-other']) {
                service.heartbeat(ALICE, id, { epoch: 0, armed: true, ttlMs: 60_000 });
            }
        }

        it('promotes the whole family on one activate: all members move, only the ones with a running turn continue, one push', async () => {
            await family();
            const result = await service.activate(ALICE, 'fam-done', { clientRequestId: 'activate-0001', epoch: 0 });
            expect(result.lease).to.include({ state: 'cloud', epoch: 1 });
            for (const id of ['fam-root', 'fam-done', 'fam-run']) {
                expect(store.get(id)!.handoff, id).to.include({ state: 'cloud', epoch: 1 });
                expect(store.get(id)!.cwd, id).to.not.equal(repos.cloud);
            }
            expect(store.get('fam-run')!.parentConversationId).to.equal('fam-root');
            expect(store.posted.map(post => post.id).sort()).to.deep.equal(['fam-root', 'fam-run']);
            expect(pushes).to.deep.equal(['fam-root']);
            // Another family stays a mirror.
            expect(isQaapHandoffMirror(store.get('fam-other')!.handoff)).to.equal(true);
            // Any member's late activate is a replay.
            expect((await service.activate(ALICE, 'fam-root', { clientRequestId: 'activate-0002', epoch: 0 })).replayed).to.equal(true);
            expect(store.posted).to.have.length(2);
        });

        it('promotes the family when any member\'s lease expired', async () => {
            await family();
            service.heartbeat(ALICE, 'fam-done', { epoch: 0, armed: true, ttlMs: 120_000 });
            clock = T0 + 61_000;
            const promoted = await service.sweepArmedMirrors(clock);
            expect(promoted.sort()).to.deep.equal(['fam-done', 'fam-other', 'fam-root', 'fam-run']);
            for (const id of ['fam-root', 'fam-done', 'fam-run']) {
                expect(store.get(id)!.handoff!.auto, id).to.deep.include({ reason: 'heartbeat_lost' });
            }
        });

        it('is all or nothing: a member whose snapshot is gone stops the promotion, no worktree is left and no turn started', async () => {
            await family();
            // Its snapshot commit does not exist (the last member to prepare fails, after the others got their worktrees).
            store.updateHandoffConversation('fam-run', conv => ({ ...conv, handoff: { ...conv.handoff!, mirrorSha: '0'.repeat(40) } }));
            await expectCode(service.activate(ALICE, 'fam-root', { clientRequestId: 'activate-0003', epoch: 0 }), 'not_found');
            for (const id of ['fam-root', 'fam-done', 'fam-run']) {
                expect(isQaapHandoffMirror(store.get(id)!.handoff), id).to.equal(true);
            }
            expect(store.posted).to.deep.equal([]);
            expect(pushes).to.deep.equal([]);
            expect(fs.readdirSync(repos.root).filter(name => name.includes('-wt'))).to.deep.equal([]);
            expect(git(repos.cloud, 'branch', '--list', 'qaap/handoff/*')).to.equal('');
        });

        it('leaves a member the desktop explicitly disarmed with the desktop', async () => {
            await family();
            service.heartbeat(ALICE, 'fam-done', { epoch: 0, armed: false });
            await service.activate(ALICE, 'fam-root', { clientRequestId: 'activate-0004', epoch: 0 });
            expect(store.get('fam-root')!.handoff).to.include({ state: 'cloud' });
            expect(isQaapHandoffMirror(store.get('fam-done')!.handoff)).to.equal(true);
        });
    });

    describe('stale mirrors', () => {
        it('keeps a stale mirror of a task moved to the computer: the record stays and only its mirror fields go', async () => {
            const day = 24 * 60 * 60 * 1000;
            await mirror('conv-moved', 0, 'mirror-m001');
            store.updateHandoffConversation('conv-moved', conv => ({ ...conv, handoff: { ...conv.handoff!, movedToDevice: { deviceId: 'dev-1', at: T0 } } }));
            clock = T0 + 8 * day;
            expect(await service.sweepStaleMirrors(clock)).to.deep.equal([]);
            const kept = store.get('conv-moved');
            expect(kept).to.not.equal(undefined);
            expect(kept!.handoff!.movedToDevice).to.deep.equal({ deviceId: 'dev-1', at: T0 });
            expect(kept!.handoff!.mirrorAt).to.equal(undefined);
            expect(kept!.handoff!.mirrorSha).to.equal(undefined);
            expect(isQaapHandoffMirror(kept!.handoff)).to.equal(false);
        });

        it('drops unarmed mirrors with no heartbeat or snapshot for 7 days, and never an armed or fresh one', async () => {
            const day = 24 * 60 * 60 * 1000;
            await mirror('conv-old', 0, 'mirror-o001');
            await mirror('conv-fresh', 0, 'mirror-f001');
            await mirror('conv-armed', 0, 'mirror-a001');
            service.heartbeat(ALICE, 'conv-armed', { epoch: 0, armed: true, ttlMs: 120_000 });
            service.heartbeat(ALICE, 'conv-old', { epoch: 0, armed: true, ttlMs: 30_000 });
            service.heartbeat(ALICE, 'conv-old', { epoch: 0, armed: false });
            clock = T0 + 6 * day;
            await mirror('conv-fresh', 0, 'mirror-f002');
            expect(await service.sweepStaleMirrors(T0 + 6 * day)).to.deep.equal([]);
            clock = T0 + 8 * day;
            expect(await service.sweepStaleMirrors(clock)).to.deep.equal(['conv-old']);
            expect(store.get('conv-old')).to.equal(undefined);
            expect(() => git(repos.cloud, 'rev-parse', '--verify', 'refs/qaap/handoff/conv-old/mirror')).to.throw();
            expect(store.get('conv-fresh')).to.not.equal(undefined);
            expect(store.get('conv-armed')).to.not.equal(undefined);
            // A conversation the cloud owns is never touched here.
            store.updateHandoffConversation('conv-fresh', conv => ({ ...conv, handoff: { state: 'cloud', epoch: 1, mirrorAt: undefined } }));
            expect(await service.sweepStaleMirrors(T0 + 30 * day)).to.deep.equal([]);
        });
    });

    describe('armed sweep', () => {
        it('promotes only armed mirrors whose armedUntil passed, with reason heartbeat_lost', async () => {
            await mirror('conv-expired', 0, 'mirror-e001');
            await mirror('conv-live', 0, 'mirror-l001');
            await mirror('conv-disarmed', 0, 'mirror-d001');
            await mirror('conv-never-armed', 0, 'mirror-n001');
            service.heartbeat(ALICE, 'conv-expired', { epoch: 0, armed: true, ttlMs: 30_000 });
            service.heartbeat(ALICE, 'conv-live', { epoch: 0, armed: true, ttlMs: 120_000 });
            service.heartbeat(ALICE, 'conv-disarmed', { epoch: 0, armed: true, ttlMs: 30_000 });
            service.heartbeat(ALICE, 'conv-disarmed', { epoch: 0, armed: false });
            // A conversation the cloud owns with a stale armedUntil is not a mirror.
            store.upsertHandoffConversation(sampleConversation(repos.cloud, { id: 'conv-cloud', handoff: { state: 'cloud', epoch: 1, armedUntil: T0 - 1 } }));

            expect(await service.sweepArmedMirrors(T0 + 29_999)).to.deep.equal([]);
            clock = T0 + 31_000;
            expect(await service.sweepArmedMirrors(clock)).to.deep.equal(['conv-expired']);
            const promoted = store.get('conv-expired')!;
            expect(promoted.handoff).to.include({ state: 'cloud', epoch: 1 });
            expect(promoted.handoff!.auto).to.deep.equal({ reason: 'heartbeat_lost', at: clock });
            expect(promoted.cwd).to.not.equal(repos.cloud);
            expect(store.posted.map(post => post.id)).to.deep.equal(['conv-expired']);
            expect(pushes).to.deep.equal(['conv-expired']);
            for (const id of ['conv-live', 'conv-disarmed', 'conv-never-armed']) {
                expect(isQaapHandoffMirror(store.get(id)!.handoff), id).to.equal(true);
            }
            expect(store.get('conv-cloud')!.handoff).to.deep.equal({ state: 'cloud', epoch: 1, armedUntil: T0 - 1 });
            // Nothing left to promote; a late activate of the desktop at the same epoch is a replay, not a second promotion.
            expect(await service.sweepArmedMirrors(clock + 10_000)).to.deep.equal([]);
            const late = await service.activate(ALICE, 'conv-expired', { clientRequestId: 'activate-late1', epoch: 0 });
            expect(late.replayed).to.equal(true);
            expect(store.posted).to.have.length(1);
            // The live one expires later.
            clock = T0 + 200_000;
            expect(await service.sweepArmedMirrors(clock)).to.deep.equal(['conv-live']);
        });

        it('does not retry a failed promotion in a tight loop', async () => {
            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 30_000 });
            let attempts = 0;
            (service as unknown as Record<string, unknown>).promoteMirror = async () => { attempts++; throw new Error('boom'); };
            const warn = console.warn;
            console.warn = () => undefined;
            try {
                expect(await service.sweepArmedMirrors(T0 + 40_000)).to.deep.equal([]);
                expect(await service.sweepArmedMirrors(T0 + 50_000)).to.deep.equal([]);
                expect(attempts).to.equal(1);
                expect(await service.sweepArmedMirrors(T0 + 40_000 + 61_000)).to.deep.equal([]);
                expect(attempts).to.equal(2);
            } finally {
                console.warn = warn;
            }
        });

        it('runs every 10 s only on the cloud runtime, and stops with the service', async () => {
            const scheduled: Array<{ intervalMs: number; job: () => void; cancelled: boolean }> = [];
            const raw = service as unknown as Record<string, unknown> & { init(): void; stop(): void };
            raw.scheduleInterval = (job: () => void, intervalMs: number) => {
                const entry = { intervalMs, job, cancelled: false };
                scheduled.push(entry);
                return entry as unknown as ReturnType<typeof setInterval>;
            };
            raw.cancelInterval = (timer: unknown) => { (timer as { cancelled: boolean }).cancelled = true; };

            raw.shouldRunSweeps = () => false;
            raw.init();
            expect(scheduled).to.deep.equal([]);

            raw.shouldRunSweeps = () => true;
            raw.init();
            expect(scheduled).to.have.length(1);
            expect(scheduled[0].intervalMs).to.equal(QAAP_HANDOFF_ARMED_SWEEP_INTERVAL_MS).and.to.equal(10_000);
            // Starting again does not stack timers.
            (service as unknown as { start(): void }).start();
            expect(scheduled).to.have.length(1);

            await mirror();
            service.heartbeat(ALICE, 'conv-123', { epoch: 0, armed: true, ttlMs: 30_000 });
            clock = T0 + 40_000;
            scheduled[0].job();
            for (let waited = 0; waited < 20_000 && store.get('conv-123')!.handoff!.state !== 'cloud'; waited += 100) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            expect(store.get('conv-123')!.handoff).to.include({ state: 'cloud', epoch: 1 });

            raw.stop();
            expect(scheduled[0].cancelled).to.equal(true);
        });
    });
});

describe('Mirror conversations in the real store', () => {
    let store: QaapAgentConversationStore;
    let events: QaapAgentConversationEvent[];

    const conversation = (id: string, cwd: string, handoff?: QaapAgentConversation['handoff']): QaapAgentConversation => ({
        id, cwd, agentId: 'claude', title: id, status: 'idle', createdAt: 1, updatedAt: 1, messages: [], ownerLogin: 'alice',
        ...(handoff ? { handoff } : {}),
    });

    beforeEach(() => {
        events = [];
        store = Object.create(QaapAgentConversationStore.prototype) as QaapAgentConversationStore;
        Object.assign(store, {
            conversations: new Map<string, QaapAgentConversation>(),
            linkedWorktreeSourceByCwd: new Map(),
            sseBatcher: { enqueue: (event: QaapAgentConversationEvent) => events.push(event) },
            flushPersist: () => undefined,
        });
    });

    it('shows a mirror that carries movedToDevice (a task moved to the computer from the phone) and hides a mirror without it', () => {
        store.upsertHandoffConversation(conversation('moved', '/repo', { state: 'local', epoch: 2, movedToDevice: { deviceId: 'dev-1', at: 4 }, mirrorAt: 5, mirrorSha: 'a'.repeat(40) }));
        store.upsertHandoffConversation(conversation('hidden', '/repo', { state: 'local', epoch: 0, mirrorAt: 5, mirrorSha: 'b'.repeat(40) }));
        expect(store.list('/repo').map(summary => summary.id)).to.deep.equal(['moved']);
        expect(store.list(undefined).map(summary => summary.id)).to.deep.equal(['moved']);
        expect(store.listAllGroupedByCwd().flatMap(group => group.conversations.map(summary => summary.id))).to.deep.equal(['moved']);
    });

    it('hides a mirror from the lists and from events until it is promoted, then announces it as new', () => {
        const mirrorHandoff = { state: 'local' as const, epoch: 0, mirrorAt: 5, mirrorSha: 'a'.repeat(40) };
        store.upsertHandoffConversation(conversation('plain', '/repo'));
        store.upsertHandoffConversation(conversation('mirrored', '/repo', mirrorHandoff));
        store.upsertHandoffConversation(conversation('returned', '/repo', { state: 'local', epoch: 2, returnedAt: 3 }));
        expect(store.list('/repo').map(summary => summary.id).sort()).to.deep.equal(['plain', 'returned']);
        expect(store.list(undefined).map(summary => summary.id).sort()).to.deep.equal(['plain', 'returned']);
        expect(store.listAllGroupedByCwd().flatMap(group => group.conversations.map(summary => summary.id)).sort()).to.deep.equal(['plain', 'returned']);
        expect(events.map(event => event.type === 'created' ? event.conversation.id : '')).to.deep.equal(['plain', 'returned']);
        // The mirror stays reachable by id for the handoff service, and never got a worktree ordinal.
        expect(store.conversations.get('mirrored')!.worktreeOrdinal).to.equal(undefined);

        // A re-mirror and a heartbeat write stay silent too.
        store.updateHandoffConversation('mirrored', conv => ({ ...conv, handoff: { ...mirrorHandoff, armedUntil: 99 } }));
        expect(events).to.have.length(2);

        // Promotion: the first the clients hear of it.
        store.updateHandoffConversation('mirrored', conv => ({ ...conv, handoff: { state: 'cloud', epoch: 1, auto: { reason: 'suspend', at: 7 } } }));
        expect(events).to.have.length(3);
        const last = events[2] as { type: string; conversation: { id: string; handoff?: { auto?: unknown } } };
        expect(last.type).to.equal('created');
        expect(last.conversation.id).to.equal('mirrored');
        // The slim projection carries the automatic marker for the UI.
        expect(last.conversation.handoff?.auto).to.deep.equal({ reason: 'suspend', at: 7 });
        expect(store.list('/repo').map(summary => summary.id).sort()).to.deep.equal(['mirrored', 'plain', 'returned']);
    });
});
