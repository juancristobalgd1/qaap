// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import {
    QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS,
    QAAP_HANDOFF_DEVICE_REQUESTS_PATH,
    QAAP_HANDOFF_IMPORT_PATH,
    type QaapHandoffDeviceRequest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { parseQaapWorkspaceRepoRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { decodeQaapHandoffFrame, encodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { assertQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { QaapCloudHandoffDesktopClient } from './qaap-cloud-handoff-desktop-client';
import type { QaapCloudHandoffTransport, QaapCloudHandoffTransportRequest, QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import { QaapDeviceHandoffService } from './qaap-device-handoff-service';
import { QaapDeviceRequestPoller } from './qaap-device-request-poller';
import { QaapHandoffConversationService, type QaapHandoffCaller } from './qaap-handoff-conversation-service';
import {
    configureRepo,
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
const DEVICE = 'device-aaaa-1111';

class TestClient extends QaapCloudHandoffDesktopClient {
    cloneCalls: string[] = [];
    bare = '';
    protected override cloneUrl(): string {
        return this.bare;
    }
    protected override async cloneRepository(owner: string, repo: string, target: string): Promise<void> {
        this.cloneCalls.push(`${owner}/${repo}`);
        await super.cloneRepository(owner, repo, target);
        configureRepo(target);
    }
}

describe('Move to a device: the desktop side (pull, families, rollback)', function (): void {
    this.timeout(90_000);
    let repos: QaapHandoffSpecRepos;
    let cloudStore: FakeHandoffStore;
    let localStore: FakeHandoffStore;
    let cloud: QaapHandoffConversationService;
    let client: TestClient;
    let device: QaapDeviceHandoffService;
    let reposRoot: string;
    let cloudRepo: string;
    const savedRoot = process.env.QAAP_REPOS_ROOT;
    let acceptRemoteTasks = true;
    let failPullFor: string | undefined;
    let failImportFor: string | undefined;
    let failExportFor: string | undefined;
    let failAckFor: string | undefined;
    let lostAckFor: string | undefined;
    let beforeAck: (() => void) | undefined;
    let cloudClock: number;
    let transferred: string[];

    function cloudBorn(id: string, overrides: Partial<QaapAgentConversation> = {}, file?: string): QaapAgentConversation {
        const cwd = path.join(repos.root, `cloud-wt-${id}`);
        git(cloudRepo, 'worktree', 'add', '-q', '-b', `cloud/${id}`, cwd, 'HEAD');
        configureRepo(cwd);
        writeFile(cwd, file ?? `notes-${id}.md`, `work of ${id}\n`);
        const conv = sampleConversation(cwd, { id, title: `Task ${id}`, ...overrides });
        cloudStore.upsertHandoffConversation(conv);
        return conv;
    }

    beforeEach(() => {
        repos = createHandoffSpecRepos('qaap-device-desktop-');
        reposRoot = path.join(repos.root, 'repos');
        process.env.QAAP_REPOS_ROOT = reposRoot;
        cloudRepo = path.join(repos.root, 'cloud-clone');
        git(repos.root, 'clone', '-q', repos.bare, cloudRepo);
        configureRepo(cloudRepo);
        git(cloudRepo, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
        cloudStore = new FakeHandoffStore();
        localStore = new FakeHandoffStore();
        transferred = [];
        failPullFor = undefined;
        failImportFor = undefined;
        failExportFor = undefined;
        failAckFor = undefined;
        lostAckFor = undefined;
        beforeAck = undefined;
        cloudClock = Date.now();
        const cloudRaw = new QaapHandoffConversationService() as unknown as Record<string, unknown>;
        cloudRaw.store = cloudStore;
        cloudRaw.worktrees = new FakeWorktrees(repos.root);
        cloudRaw.auth = {
            resolveOwnedRepositoryCwd: (_ctx: unknown, repo: string) => repo === 'github:octo/repo' ? { kind: 'ok', cwd: cloudRepo } : { kind: 'denied' },
            logSecurityEvent: () => undefined,
        };
        cloudRaw.fetchBase = async () => undefined;
        cloudRaw.now = () => cloudClock;
        cloud = cloudRaw as unknown as QaapHandoffConversationService;

        const route = async (request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> => {
            const reply = (status: number, value: unknown): QaapCloudHandoffTransportResponse => ({ status, body: Buffer.from(JSON.stringify(value)) });
            const json = (): Record<string, unknown> => JSON.parse(request.body!.toString('utf8')) as Record<string, unknown>;
            try {
                if (request.path === QAAP_HANDOFF_IMPORT_PATH) {
                    const incoming = decodeQaapHandoffFrame(request.body!);
                    if ((incoming.header as { conversation: { id: string } }).conversation.id === failImportFor) {
                        throw new QaapHandoffError('bundle_invalid', 'the cloud refused it');
                    }
                    return reply(201, await cloud.importConversation(ALICE, incoming.header, incoming.bundle, DEVICE));
                }
                const match = /\/conversations\/([^/]+)\/(export|lease|pull|device-ack|device-claim)$/.exec(request.path)!;
                transferred.push(`${match[2]}:${match[1]}`);
                if (match[2] === 'lease') {
                    return reply(200, cloud.lease(ALICE, match[1]));
                }
                if (match[2] === 'export') {
                    if (failExportFor === match[1]) {
                        throw new QaapHandoffError('bundle_invalid', 'the cloud could not export it');
                    }
                    const frame = await cloud.exportConversation(ALICE, match[1], json(), DEVICE);
                    return { status: 200, body: encodeQaapHandoffFrame(frame.header, frame.bundle) };
                }
                if (match[2] === 'pull') {
                    if (failPullFor === match[1]) {
                        throw new QaapHandoffError('snapshot_failed', 'the cloud could not snapshot it');
                    }
                    const frame = await cloud.pullConversation(ALICE, match[1], json(), DEVICE);
                    return { status: 200, body: encodeQaapHandoffFrame(frame.header, frame.bundle) };
                }
                if (match[2] === 'device-claim') {
                    return reply(200, cloud.claimDeviceRequest(ALICE, match[1], json(), DEVICE));
                }
                beforeAck?.();
                if (lostAckFor === match[1] && json().ok === true) {
                    // The cloud took the acknowledgement, but its answer never reached the desktop.
                    cloud.deviceAck(ALICE, match[1], json(), DEVICE);
                    throw new QaapHandoffError('cloud_unreachable', 'the answer was lost');
                }
                if (failAckFor === match[1] && json().ok === true) {
                    throw new QaapHandoffError('cloud_unreachable', 'the cloud did not answer');
                }
                return reply(200, cloud.deviceAck(ALICE, match[1], json(), DEVICE));
            } catch (error) {
                const handoff = error as QaapHandoffError;
                return reply(handoff.code === 'not_found' ? 404 : handoff.code === 'snapshot_failed' ? 500 : handoff.code === 'bundle_invalid' ? 422 : handoff.code === 'cloud_unreachable' ? 502 : 409, { error: handoff.code, message: handoff.message });
            }
        };
        const transport: QaapCloudHandoffTransport = { send: async request => route(request) };
        const raw = new TestClient() as unknown as Record<string, unknown>;
        raw.store = localStore;
        raw.worktrees = new FakeWorktrees(repos.root);
        raw.transport = transport;
        client = raw as unknown as TestClient;
        client.bare = repos.bare;
        const deviceRaw = new QaapDeviceHandoffService() as unknown as Record<string, unknown>;
        deviceRaw.store = localStore;
        deviceRaw.client = client;
        deviceRaw.sleep = async () => undefined;
        // "Accept tasks from my other devices" (on by default): the switch the service reads before it takes a request.
        deviceRaw.settings = { get: () => ({ enabled: false, acceptRemoteTasks: acceptRemoteTasks }) };
        device = deviceRaw as unknown as QaapDeviceHandoffService;
    });

    afterEach(() => {
        if (savedRoot === undefined) {
            delete process.env.QAAP_REPOS_ROOT;
        } else {
            process.env.QAAP_REPOS_ROOT = savedRoot;
        }
        acceptRemoteTasks = true;
        repos.cleanup();
    });

    async function request(rootId: string, memberId = rootId): Promise<QaapHandoffDeviceRequest[]> {
        const result = await cloud.sendToDevice(ALICE, memberId, { deviceId: DEVICE });
        expect(result.conversationIds[0]).to.equal(rootId);
        return [...result.requests];
    }

    it('pulls a conversation born in the cloud: clones the repository into the canonical workspace path, creates it here under the same id', async () => {
        cloudBorn('root', { status: 'streaming' });
        cloudStore.activeTasks.set('root', ['t1']);
        const requests = await request('root');
        expect(requests[0]).to.include({ kind: 'pull', continuation: true });
        await device.handleRequests(requests);

        const clone = path.join(reposRoot, 'users', '_dev', 'octo', 'repo');
        expect(client.cloneCalls).to.deep.equal(['octo/repo']);
        expect(fs.existsSync(path.join(clone, '.git'))).to.equal(true);
        // The identity of that path is the project's one card (owner/repo), whatever the login segment.
        expect(parseQaapWorkspaceRepoRoot(clone)).to.include({ owner: 'octo', repo: 'repo' });
        const local = localStore.get('root')!;
        expect(local.parallelBaseCwd).to.equal(clone);
        expect(local.cwd).to.not.equal(clone);
        expect(local.worktreeBranch).to.equal('qaap/handoff/root');
        expect(local.handoff).to.include({ state: 'local', epoch: 1 });
        expect(local.handoff!.movedHereAt).to.be.a('number');
        expect(fs.readFileSync(path.join(local.cwd, 'notes-root.md'), 'utf8')).to.equal('work of root\n');
        expect(local.messages.some(message => (message.traceEvents ?? []).some(event => 'message' in event && event.message === 'Moved here from the cloud'))).to.equal(true);
        // The cloud finished the move and the cancelled turn continues here.
        expect(cloudStore.get('root')!.handoff).to.include({ state: 'local', epoch: 1 });
        expect(cloudStore.get('root')!.handoff!.movedToDevice).to.deep.include({ deviceId: DEVICE });
        expect(localStore.posted).to.have.length(1);
        expect(localStore.posted[0].content).to.match(/moved from the cloud/);
    });

    it('never makes a second card: a repository this computer already has is used, not cloned again', async () => {
        const existingRoot = path.join(reposRoot, 'users', 'jc', 'octo', 'repo');
        fs.mkdirSync(path.dirname(existingRoot), { recursive: true });
        git(repos.root, 'clone', '-q', repos.bare, existingRoot);
        configureRepo(existingRoot);
        localStore.upsertHandoffConversation(sampleConversation(existingRoot, { id: 'earlier', ownerLogin: 'jc' }));
        cloudBorn('root');
        await device.handleRequests(await request('root'));
        expect(client.cloneCalls).to.deep.equal([]);
        expect(fs.existsSync(path.join(reposRoot, 'users', '_dev'))).to.equal(false);
        const local = localStore.get('root')!;
        expect(local.parallelBaseCwd).to.equal(existingRoot);
        expect(local.ownerLogin).to.equal('jc');
        // One project: the earlier conversation's clone is the source clone of the arrived one.
        expect(localStore.get('earlier')!.cwd).to.equal(local.parallelBaseCwd);
        expect(parseQaapWorkspaceRepoRoot(local.parallelBaseCwd!)).to.include({ owner: 'octo', repo: 'repo' });
    });

    it('takes the whole family or nothing: the children keep their parent link, and only the running one continues', async () => {
        cloudBorn('root');
        cloudBorn('child-a', { parentConversationId: 'root', createdAt: 5_000_000 });
        cloudBorn('child-b', { parentConversationId: 'root', createdAt: 6_000_000, status: 'streaming' });
        cloudStore.activeTasks.set('child-b', ['t1']);
        const requests = await request('root', 'child-a');
        await device.handleRequests(requests);
        for (const id of ['root', 'child-a', 'child-b']) {
            expect(localStore.get(id), id).to.not.equal(undefined);
            expect(cloudStore.get(id)!.handoff, id).to.include({ state: 'local', epoch: 1 });
            // Once the whole family is here and confirmed, every member carries the computer's remote-control marker.
            expect(localStore.get(id)!.remoteControl, id).to.deep.include({ requestId: requests.find(item => item.conversationId === id)?.requestId ?? 'none' });
        }
        expect(localStore.get('child-a')!.parentConversationId).to.equal('root');
        expect(localStore.get('child-b')!.parentConversationId).to.equal('root');
        expect(localStore.posted.map(post => post.id)).to.deep.equal(['child-b']);
        // One clone for the three of them.
        expect(client.cloneCalls).to.deep.equal(['octo/repo']);
    });

    it('every member with unfinished work continues here, not only the root; the parent is told its subtasks came along', async () => {
        const unanswered = [{ id: 'u9', role: 'user' as const, content: 'Do the helper part', createdAt: 1_700_000_000_000 }];
        cloudBorn('root', { status: 'streaming' });
        cloudStore.activeTasks.set('root', ['t0']);
        cloudBorn('child-a', { parentConversationId: 'root', createdAt: 5_000_000, messages: unanswered });
        cloudBorn('child-b', { parentConversationId: 'root', createdAt: 6_000_000, status: 'streaming', title: 'Task child-b' });
        cloudStore.activeTasks.set('child-b', ['t1']);
        cloudBorn('child-done', { parentConversationId: 'root', createdAt: 7_000_000 });
        await device.handleRequests(await request('root'));
        const posted = localStore.posted.map(post => post.id);
        expect(posted).to.have.members(['root', 'child-a', 'child-b']);
        // Helpers first, the conversation that delegated to them last.
        expect(posted[posted.length - 1]).to.equal('root');
        const rootMessage = localStore.posted.find(post => post.id === 'root')!.content;
        for (const id of ['child-a', 'child-b', 'child-done']) {
            expect(rootMessage, id).to.contain(`(${id})`);
        }
        expect(rootMessage).to.contain('do NOT delegate them again');
        expect(localStore.posted.find(post => post.id === 'child-a')!.content).to.not.contain('delegated');
    });

    it('rolls everything back when one member fails: nothing stays here, the cloud restores the family and tells the phone', async () => {
        cloudBorn('root');
        cloudBorn('child-a', { parentConversationId: 'root', createdAt: 5_000_000 });
        cloudBorn('child-b', { parentConversationId: 'root', createdAt: 6_000_000 });
        const requests = await request('root');
        failPullFor = 'child-b';
        await device.handleRequests(requests);
        for (const id of ['root', 'child-a', 'child-b']) {
            // A rolled-back arrival never keeps a copy here, so it can never carry a marker.
            expect(localStore.get(id), id).to.equal(undefined);
            const handoff = cloudStore.get(id)!.handoff!;
            expect(handoff, id).to.not.have.property('pendingDevice');
            expect(handoff.deviceFailure, id).to.deep.include({ deviceId: DEVICE, reason: 'error' });
            expect(handoff.state, id).to.equal('cloud');
        }
        // The pulled worktrees are gone again (only the cloud's own and the clone remain).
        const leftovers = fs.readdirSync(repos.root).filter(name => /^repo-wt\d+$/.test(name));
        expect(leftovers).to.deep.equal([]);
        expect(localStore.posted).to.deep.equal([]);
    });

    it('brings back a conversation this computer sent to the cloud earlier, through the normal bring-back', async () => {
        localStore.upsertHandoffConversation(sampleConversation(repos.local, { id: 'conv-123' }));
        await client.moveToCloud('conv-123');
        expect(localStore.get('conv-123')!.handoff).to.include({ state: 'cloud', epoch: 1 });
        const requests = await request('conv-123');
        expect(requests[0].kind).to.equal('return');
        await device.handleRequests(requests);
        expect(localStore.get('conv-123')!.handoff).to.include({ state: 'local', epoch: 2 });
        expect(cloudStore.get('conv-123')!.handoff).to.include({ state: 'local', epoch: 2 });
        expect(transferred).to.include('export:conv-123');
    });

    it('sends an already returned member back to the cloud when a later member of the family fails', async () => {
        localStore.upsertHandoffConversation(sampleConversation(repos.local, { id: 'conv-123' }));
        await client.moveToCloud('conv-123');
        cloudStore.updateHandoffConversation('conv-123', conv => ({ ...conv, cwd: conv.cwd }));
        // A cloud-born child of the moved conversation.
        cloudBorn('child-a', { parentConversationId: 'conv-123', createdAt: 5_000_000 });
        const requests = await request('conv-123');
        expect(requests.map(item => item.kind)).to.deep.equal(['return', 'pull']);
        failPullFor = 'child-a';
        await device.handleRequests(requests);
        // Not split: the root is in the cloud again, the child never left it.
        expect(localStore.get('conv-123')!.handoff).to.include({ state: 'cloud' });
        expect(cloudStore.get('conv-123')!.handoff).to.include({ state: 'cloud' });
        expect(localStore.get('child-a')).to.equal(undefined);
        expect(cloudStore.get('child-a')!.handoff!.deviceFailure).to.deep.include({ reason: 'error' });
    });

    describe('an acknowledgement that is late or fails (nothing is writable on both sides)', () => {
        const arrivingOf = (id: string): boolean => !!localStore.get(id)?.handoff?.arriving;

        it('keeps the pulled copy read-only until the cloud confirms, then makes it writable', async () => {
            cloudBorn('root');
            let seenDuringAck: { arriving: boolean; writable: boolean } | undefined;
            beforeAck = () => {
                const conv = localStore.get('root')!;
                let writable = true;
                try {
                    assertQaapConversationWritableHere(conv, 'local');
                } catch {
                    writable = false;
                }
                seenDuringAck = { arriving: arrivingOf('root'), writable };
            };
            await device.handleRequests(await request('root'));
            expect(seenDuringAck).to.deep.equal({ arriving: true, writable: false });
            expect(arrivingOf('root')).to.equal(false);
            expect(() => assertQaapConversationWritableHere(localStore.get('root')!, 'local')).to.not.throw();
        });

        it('keeps asking the cloud to wait while it works ("still working on it"), for every member', async () => {
            cloudBorn('root');
            cloudBorn('child-a', { parentConversationId: 'root', createdAt: 5_000_000 });
            await device.handleRequests(await request('root'));
            expect(transferred.filter(item => item.startsWith('device-claim:')).sort()).to.deep.equal(['device-claim:child-a', 'device-claim:root']);
        });

        it('discards the copy when the cloud already took the request back, keeps the clone, and a new Move to device works', async () => {
            cloudBorn('root');
            const requests = await request('root');
            // The cloud restored the request after its window, between the pull and the acknowledgement.
            beforeAck = () => { cloudClock += QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1; cloud.sweepPendingDevices(cloudClock); beforeAck = undefined; };
            await device.handleRequests(requests);
            expect(localStore.get('root')).to.equal(undefined);
            expect(fs.existsSync(path.join(reposRoot, 'users', '_dev', 'octo', 'repo', '.git'))).to.equal(true);
            expect(fs.readdirSync(repos.root).filter(name => /^repo-wt\d+$/.test(name))).to.deep.equal([]);
            expect(cloudStore.get('root')!.handoff!.deviceFailure).to.deep.include({ reason: 'timeout' });
            expect(localStore.posted).to.deep.equal([]);
            // Asking again is not refused because of the old copy.
            await device.handleRequests(await request('root'));
            expect(localStore.get('root')!.handoff).to.include({ state: 'local', epoch: 1 });
            expect(client.cloneCalls).to.have.length(1);
        });

        it('treats the family as one when the cloud restored it: nothing stays here, the cloud has all of it', async () => {
            cloudBorn('root');
            cloudBorn('child-a', { parentConversationId: 'root', createdAt: 5_000_000 });
            const requests = await request('root');
            beforeAck = () => { cloudClock += QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1; cloud.sweepPendingDevices(cloudClock); beforeAck = undefined; };
            await device.handleRequests(requests);
            for (const id of ['root', 'child-a']) {
                expect(localStore.get(id), id).to.equal(undefined);
                expect(cloudStore.get(id)!.handoff, id).to.not.have.property('pendingDevice');
                expect(cloudStore.get(id)!.handoff!.deviceFailure, id).to.deep.include({ reason: 'timeout' });
            }
        });

        it('rolls back when an acknowledgement fails for the second member: the first goes back to the cloud, the second is discarded', async () => {
            cloudBorn('root');
            cloudBorn('child-a', { parentConversationId: 'root', createdAt: 5_000_000 });
            const requests = await request('root');
            failAckFor = 'child-a';
            // The clone this computer made has a GitHub remote (the spec clones from a local bare repository).
            beforeAck = () => {
                git(path.join(reposRoot, 'users', '_dev', 'octo', 'repo'), 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
                beforeAck = undefined;
            };
            await device.handleRequests(requests);
            // Not split: nothing of the family is writable here, the confirmed member is back in the cloud.
            expect(localStore.get('child-a')).to.equal(undefined);
            expect(localStore.get('root')!.handoff!.state).to.equal('cloud');
            expect(cloudStore.get('root')!.handoff).to.include({ state: 'cloud' });
            expect(cloudStore.get('root')!.handoff).to.not.have.property('pendingDevice');
            expect(localStore.posted).to.deep.equal([]);
            // The member whose confirmation never arrived was told it failed: the cloud put it back and flags it for the phone.
            expect(cloudStore.get('child-a')!.handoff).to.not.have.property('pendingDevice');
            expect(cloudStore.get('child-a')!.handoff!.deviceFailure).to.deep.include({ reason: 'error' });
        });

        it('replaces the leftover of an earlier unconfirmed arrival instead of refusing with a conflict', async () => {
            cloudBorn('root');
            const first = await request('root');
            // A crash after the pull: the copy stays, read-only, and the cloud takes the request back.
            failAckFor = 'root';
            await device.handleRequests(first);
            cloudClock += QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1;
            cloud.sweepPendingDevices(cloudClock);
            localStore.upsertHandoffConversation({ ...sampleConversation(repos.local, { id: 'root' }), handoff: { state: 'local', epoch: 1, arriving: { requestId: 'req-old', since: 1 } } });
            failAckFor = undefined;
            await device.handleRequests(await request('root'));
            expect(localStore.get('root')!.handoff).to.include({ state: 'local', epoch: 1 });
            expect(localStore.get('root')!.handoff).to.not.have.property('arriving');
        });

        it('settles an arrival nobody finished with the cloud: confirmed there means writable, otherwise thrown away', async () => {
            cloudBorn('root');
            const [req] = await request('root');
            // The cloud confirmed (ack ok) but this computer crashed before finishing: the copy is still marked arriving.
            await client.pullFromCloud(req);
            cloud.deviceAck(ALICE, 'root', { requestId: req.requestId, ok: true }, DEVICE);
            expect(localStore.get('root')!.handoff!.arriving).to.not.equal(undefined);
            await device.discardStaleArrivals(Date.now() + 11 * 60_000);
            expect(localStore.get('root')!.handoff).to.not.have.property('arriving');
            // An arrival the cloud never confirmed (and has restored) is discarded.
            cloudBorn('other');
            const [otherReq] = await request('other');
            await client.pullFromCloud(otherReq);
            cloudClock += QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1;
            cloud.sweepPendingDevices(cloudClock);
            await device.discardStaleArrivals(Date.now() + 11 * 60_000);
            expect(localStore.get('other')).to.equal(undefined);
            // A recent one is left alone.
            cloudBorn('recent');
            const [recentReq] = await request('recent');
            await client.pullFromCloud(recentReq);
            await device.discardStaleArrivals(Date.now());
            expect(localStore.get('recent')).to.not.equal(undefined);
        });

        it('keeps a first message on this computer until its turn starts: a restart after the cloud confirmed starts it once', async () => {
            cloudBorn('root', { messages: [] });
            const { requests: [req] } = await cloud.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'Build the login page' } });
            await client.pullFromCloud(req);
            // The message stays in the copy, marked with the arrival (persisted), so a restart still finds it.
            expect(localStore.get('root')!.messages.filter(message => message.content === 'Build the login page')).to.have.length(1);
            expect(localStore.get('root')!.handoff!.arriving).to.include({ requestId: req.requestId });
            expect(localStore.get('root')!.handoff!.arriving!.firstTurn).to.not.equal(undefined);
            await client.acknowledgeDeviceRequest(req, { ok: true });
            // The app stops here: the cloud confirmed, the turn never started. The restart starts it once.
            await device.discardStaleArrivals(Date.now() + 11 * 60_000);
            expect(localStore.posted.map(post => post.content)).to.deep.equal(['Build the login page']);
            // The phone sent it here, so it can control it after the restart too.
            expect(localStore.get('root')!.remoteControl).to.include({ requestId: req.requestId });
            expect(localStore.get('root')!.messages.some(message => message.content === 'Build the login page')).to.equal(false);
            expect(localStore.get('root')!.handoff).to.not.have.property('arriving');
            await device.discardStaleArrivals(Date.now() + 22 * 60_000);
            expect(localStore.posted).to.have.length(1);
        });

        it('keeps the first message when the cloud has not confirmed the arrival: it is discarded here and the cloud still holds it', async () => {
            cloudBorn('root', { messages: [] });
            const { requests: [req] } = await cloud.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'Build the login page' } });
            await client.pullFromCloud(req);
            cloudClock += QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS + 1;
            cloud.sweepPendingDevices(cloudClock);
            await device.discardStaleArrivals(Date.now() + 11 * 60_000);
            expect(localStore.get('root')).to.equal(undefined);
            expect(localStore.posted).to.deep.equal([]);
            expect(cloudStore.get('root')!.messages.filter(message => message.content === 'Build the login page')).to.have.length(1);
        });

        it('a lost answer to the acknowledgement sends the arrival back with its first message, so the cloud keeps it', async () => {
            cloudBorn('root', { messages: [] });
            const { requests } = await cloud.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'Build the login page' } });
            // Record what the desktop holds at the moment it sends the arrival back: the message must still be in it.
            const sentBack: string[][] = [];
            const moveToCloud = client.moveToCloud.bind(client);
            client.moveToCloud = async (conversationId, options) => {
                sentBack.push((localStore.get(conversationId)?.messages ?? []).map(message => message.content));
                return moveToCloud(conversationId, options);
            };
            lostAckFor = 'root';
            await device.handleRequests([...requests]);
            lostAckFor = undefined;
            expect(sentBack).to.have.length.greaterThan(0);
            expect(sentBack.every(messages => messages.includes('Build the login page'))).to.equal(true);
            expect(cloudStore.get('root')!.messages.filter(message => message.content === 'Build the login page')).to.have.length(1);
        });

        it('a first message whose turn cannot start stays in the conversation as an unanswered message, once', async () => {
            cloudBorn('root', { messages: [] });
            const { requests } = await cloud.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'Build the login page' } });
            localStore.postUserMessage = () => { throw new Error('the store refused the turn'); };
            await device.handleRequests([...requests]);
            const local = localStore.get('root')!;
            expect(local.messages.filter(message => message.content === 'Build the login page')).to.have.length(1);
            expect(local.handoff).to.not.have.property('arriving');
        });

        it('never discards a pulled copy somebody already wrote to or that is running', async () => {
            cloudBorn('root');
            const [req] = await request('root');
            const pulled = await client.pullFromCloud(req);
            localStore.updateHandoffConversation('root', conv => ({ ...conv, messages: [...conv.messages, { id: 'late', role: 'user', content: 'hi', createdAt: 9 }] }));
            expect(await client.discardPulled(pulled)).to.equal(false);
            expect(localStore.get('root')).to.not.equal(undefined);
            localStore.updateHandoffConversation('root', conv => ({ ...conv, messages: conv.messages.slice(0, pulled.messageCount), status: 'streaming' }));
            expect(await client.discardPulled(pulled)).to.equal(false);
            localStore.updateHandoffConversation('root', conv => ({ ...conv, status: 'idle' }));
            expect(await client.discardPulled(pulled)).to.equal(true);
            expect(localStore.get('root')).to.equal(undefined);
        });

        it('copies what the cloud importer copies: queued messages, a finished compaction and the effort', async () => {
            cloudBorn('root', {
                effort: 'high',
                pendingUserMessages: [{ id: 'q1', content: 'next', createdAt: 5 }],
                contextCompaction: { status: 'complete', summary: 'short', startedAt: 1, compactedMessageCount: 1, sourceMessageCount: 2 } as never,
            });
            await device.handleRequests(await request('root'));
            const local = localStore.get('root')!;
            expect(local.effort).to.equal('high');
            expect(local.pendingUserMessages).to.deep.equal([{ id: 'q1', content: 'next', createdAt: 5 }]);
            expect(local.contextCompaction).to.include({ status: 'complete', summary: 'short' });
        });

        it('checks before anything moves that a returned member is still here and idle: a busy one keeps the whole family where it is', async () => {
            localStore.upsertHandoffConversation(sampleConversation(repos.local, { id: 'conv-123' }));
            await client.moveToCloud('conv-123');
            cloudBorn('child-a', { parentConversationId: 'conv-123', createdAt: 5_000_000 });
            const requests = await request('conv-123');
            localStore.updateHandoffConversation('conv-123', conv => ({ ...conv, status: 'streaming' }));
            await device.handleRequests(requests);
            expect(transferred.filter(item => item.startsWith('export:') || item.startsWith('pull:'))).to.deep.equal([]);
            expect(localStore.get('child-a')).to.equal(undefined);
            expect(cloudStore.get('conv-123')!.handoff).to.include({ state: 'cloud' });
            expect(cloudStore.get('child-a')!.handoff!.deviceFailure).to.deep.include({ reason: 'error' });
        });

        it('refuses a repository whose name would leave the workspace directory', async () => {
            const resolve = (identity: string): Promise<string> => (client as unknown as { resolveLocalRepository(id: string): Promise<string> }).resolveLocalRepository(identity);
            for (const identity of ['github:./repo', 'github:../repo', 'github:owner/..', 'github:owner/.', 'owner/repo']) {
                await resolve(identity).then(() => expect.fail(`${identity} must be refused`), error => expect((error as QaapHandoffError).code).to.equal('not_github_remote'));
            }
            expect(client.cloneCalls).to.deep.equal([]);
        });
    });

    describe('task families in the manual moves', () => {
        /** A local family: the root in the repository, each child in its own worktree. */
        function localFamily(extra: Partial<Record<string, Partial<QaapAgentConversation>>> = {}): void {
            localStore.upsertHandoffConversation(sampleConversation(repos.local, { id: 'root', title: 'Root', ...(extra.root ?? {}) }));
            for (const id of ['child-a', 'child-b']) {
                const cwd = path.join(repos.root, `local-wt-${id}`);
                git(repos.local, 'worktree', 'add', '-q', '-b', `local/${id}`, cwd, 'HEAD');
                configureRepo(cwd);
                localStore.upsertHandoffConversation(sampleConversation(cwd, {
                    id, title: `Child ${id}`, parentConversationId: 'root', createdAt: id === 'child-a' ? 5_000_000 : 6_000_000, ...(extra[id] ?? {}),
                }));
            }
        }

        it('moves the family to the cloud together: children keep their parent link, a running child continues there', async () => {
            localFamily({ 'child-b': { status: 'streaming' } });
            localStore.activeTasks.set('child-b', ['t1']);
            const result = await client.moveToCloud('child-a');
            expect(result).to.include({ ok: true, state: 'cloud' });
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(localStore.get(id)!.handoff, id).to.include({ state: 'cloud', epoch: 1 });
                expect(cloudStore.get(id)!.handoff, id).to.include({ state: 'cloud', epoch: 1 });
            }
            expect(cloudStore.get('child-a')!.parentConversationId).to.equal('root');
            expect(localStore.cancelled).to.deep.equal(['child-b']);
            expect(cloudStore.posted.map(post => post.id)).to.deep.equal(['child-b']);
        });

        it('moves every unfinished member to the cloud, helpers with a task nobody answered included, and tells the parent not to delegate again', async () => {
            localFamily({
                root: { status: 'streaming' },
                'child-a': { messages: [{ id: 'u9', role: 'user', content: 'Do the helper part', createdAt: 1_700_000_000_000 }] },
            });
            localStore.activeTasks.set('root', ['t0']);
            await client.moveToCloud('root');
            expect(cloudStore.posted.map(post => post.id)).to.have.members(['root', 'child-a']);
            const rootMessage = cloudStore.posted.find(post => post.id === 'root')!.content;
            expect(rootMessage).to.contain('(child-a)').and.to.contain('(child-b)').and.to.contain('do NOT delegate them again');
        });

        it('continues every running helper in the cloud although stopping the root cascades the Stop to them first', async () => {
            localFamily({ root: { status: 'streaming' }, 'child-a': { status: 'streaming' }, 'child-b': { status: 'streaming' } });
            for (const id of ['root', 'child-a', 'child-b']) {
                localStore.activeTasks.set(id, [`t-${id}`]);
            }
            const original = localStore.cancel.bind(localStore);
            localStore.cancel = (id: string) => {
                const result = original(id);
                if (id === 'root') {
                    original('child-a');
                    original('child-b');
                }
                return result;
            };
            await client.moveToCloud('root');
            expect(cloudStore.posted.map(post => post.id)).to.have.members(['root', 'child-a', 'child-b']);
        });

        it('refuses a family that is too big as a whole, before anything moves', async () => {
            localStore.upsertHandoffConversation(sampleConversation(repos.local, { id: 'root', title: 'Root' }));
            for (let index = 0; index < 24; index++) {
                localStore.upsertHandoffConversation(sampleConversation(repos.local, { id: `big-${index}`, parentConversationId: 'root', createdAt: index + 1 }));
            }
            await client.moveToCloud('root').then(() => expect.fail('expected a refusal'), error => expect((error as QaapHandoffError).code).to.equal('family_ineligible'));
            for (const conv of localStore.conversations.values()) {
                expect(conv.handoff, conv.id).to.equal(undefined);
            }
            expect(cloudStore.conversations.size).to.equal(0);
        });

        it('is all or nothing before anything moves: the member that cannot move is named', async () => {
            localFamily();
            localStore.updateHandoffConversation('child-b', conv => ({ ...conv, cwd: fs.mkdtempSync(path.join(repos.root, 'not-a-repo-')) }));
            try {
                await client.moveToCloud('root');
                expect.fail('expected a refusal');
            } catch (error) {
                expect((error as QaapHandoffError).code).to.equal('family_ineligible');
                expect((error as QaapHandoffError).message).to.contain('Child child-b');
            }
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(localStore.get(id)!.handoff, id).to.equal(undefined);
                expect(cloudStore.get(id), id).to.equal(undefined);
            }
            expect(localStore.cancelled).to.deep.equal([]);
        });

        it('brings the members already moved back when the cloud refuses a later one', async () => {
            localFamily();
            failImportFor = 'child-b';
            await client.moveToCloud('root').then(() => expect.fail('expected a failure'), error => expect((error as QaapHandoffError).code).to.equal('bundle_invalid'));
            expect(localStore.get('root')!.handoff).to.include({ state: 'local' });
            expect(localStore.get('child-a')!.handoff).to.include({ state: 'local' });
            expect(localStore.get('child-b')!.handoff).to.equal(undefined);
        });

        it('brings the whole family back, and sends the first ones to the cloud again when a later one fails', async () => {
            localFamily();
            await client.moveToCloud('root');
            await client.bringBack('child-a');
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(localStore.get(id)!.handoff, id).to.include({ state: 'local', epoch: 2 });
            }
            await client.moveToCloud('root');
            failExportFor = 'child-b';
            await client.bringBack('root').then(() => expect.fail('expected a failure'), () => undefined);
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(localStore.get(id)!.handoff!.state, id).to.equal('cloud');
            }
        });

        it('refuses to bring a family back while one member still has a turn running in the cloud, changing nothing', async () => {
            localFamily();
            await client.moveToCloud('root');
            cloudStore.updateHandoffConversation('child-a', conv => ({ ...conv, status: 'streaming' }));
            await client.bringBack('root').then(() => expect.fail('expected a refusal'), error => expect((error as QaapHandoffError).code).to.equal('busy'));
            for (const id of ['root', 'child-a', 'child-b']) {
                expect(localStore.get(id)!.handoff!.state, id).to.equal('cloud');
            }
        });
    });

    describe('the first turn and the continuation of a request', () => {
        it('a new task started on the phone runs its first message here once: the continuation text is not posted', async () => {
            cloudBorn('root', { messages: [] });
            const { requests } = await cloud.sendToDevice(ALICE, 'root', { deviceId: DEVICE, start: { message: 'Build the login page' } });
            expect(requests[0]).to.include({ firstTurn: true, continuation: true });
            // Call through, but also record the message in the conversation the way the real store does.
            const original = localStore.postUserMessage.bind(localStore);
            localStore.postUserMessage = (id: string, content: string) => {
                localStore.updateHandoffConversation(id, conv => ({
                    ...conv, messages: [...conv.messages, { id: `posted-${conv.messages.length}`, role: 'user', content, createdAt: 1 }],
                }));
                return original(id, content);
            };
            await device.handleRequests([...requests]);
            const local = localStore.get('root')!;
            expect(local.messages.filter(message => message.content === 'Build the login page')).to.have.length(1);
            expect(localStore.posted.map(post => post.content)).to.deep.equal(['Build the login page']);
            expect(localStore.posted.some(post => /moved from the cloud/.test(post.content))).to.equal(false);
            // Nothing was moved: neither the row in the transcript nor the mark behind the "Moved here from the cloud" toast.
            expect(JSON.stringify(local.messages)).to.not.include('Moved here from the cloud');
            expect(local.handoff!.movedHereAt).to.equal(undefined);
        });

        it('a continuation without a first turn still posts the continuation message', async () => {
            cloudBorn('root', { status: 'streaming' });
            cloudStore.activeTasks.set('root', ['t1']);
            const requests = await request('root');
            expect(requests[0]).to.not.have.property('firstTurn');
            expect(requests[0]).to.include({ continuation: true });
            await device.handleRequests(requests);
            expect(localStore.posted).to.have.length(1);
            expect(localStore.posted[0].content).to.match(/moved from the cloud/);
        });

        it('refuses the requests when this computer does not accept remote tasks: nothing is cloned or created here, the ack says so', async () => {
            cloudBorn('root');
            const requests = await request('root');
            acceptRemoteTasks = false;
            const outcomes: Array<{ readonly ok: boolean; readonly error?: string; readonly declined?: boolean }> = [];
            const internals = device as unknown as {
                acknowledge: (req: QaapHandoffDeviceRequest, outcome: { readonly ok: boolean; readonly error?: string; readonly declined?: boolean }, attempts?: number) => Promise<void>;
            };
            const original = internals.acknowledge.bind(device);
            internals.acknowledge = (req, outcome, attempts) => {
                outcomes.push(outcome);
                return original(req, outcome, attempts);
            };
            await device.handleRequests(requests);
            expect(outcomes).to.have.length(1);
            expect(outcomes[0]).to.include({ ok: false, declined: true });
            expect(outcomes[0].error).to.match(/does not accept remote tasks/);
            expect(client.cloneCalls).to.deep.equal([]);
            expect(localStore.get('root')).to.equal(undefined);
            expect(localStore.posted).to.deep.equal([]);
        });
    });

    it('does not take a request that is delivered twice at once', async () => {
        cloudBorn('root');
        const requests = await request('root');
        await Promise.all([device.handleRequests(requests), device.handleRequests(requests)]);
        expect(client.cloneCalls).to.have.length(1);
        expect(transferred.filter(item => item === 'pull:root')).to.have.length(1);
    });
});

describe('QaapDeviceRequestPoller (presence and mailbox on the desktop)', () => {
    class TestPoller extends QaapDeviceRequestPoller {
        slept: number[] = [];
        protected override sleep(ms: number): Promise<void> {
            this.slept.push(ms);
            return Promise.resolve();
        }
        runningFlag(): boolean {
            return this.running;
        }
        setRunning(value: boolean): void {
            this.running = value;
        }
        pausedFlag(): boolean {
            return this.paused;
        }
        loopOnce(): Promise<void> {
            return this.loop();
        }
    }
    const request = (id: string): QaapHandoffDeviceRequest => ({ requestId: `req-${id}`, conversationId: id, rootConversationId: id, kind: 'pull', continuation: false, requestedAt: 1 });
    let sent: QaapCloudHandoffTransportRequest[];
    let answers: Array<QaapCloudHandoffTransportResponse | Error>;
    let handled: QaapHandoffDeviceRequest[][];
    let poller: TestPoller;
    let linked: boolean;
    let statusAnswers: Array<{ linked: boolean; unknown?: true }>;
    let unlinkedCalls: number;
    let commandCalls: Array<{ commands: unknown[]; startedAt: number }>;
    let supportCalls: Array<{ supported: boolean; watches: unknown[] }>;

    beforeEach(() => {
        sent = [];
        answers = [];
        handled = [];
        linked = true;
        statusAnswers = [];
        const raw = new TestPoller() as unknown as Record<string, unknown>;
        raw.transport = {
            send: async (req: QaapCloudHandoffTransportRequest) => {
                sent.push(req);
                const next = answers.shift() ?? { status: 200, body: Buffer.from('{"requests":[]}') };
                if (next instanceof Error) {
                    throw next;
                }
                return next;
            },
            status: async () => statusAnswers.shift() ?? { linked },
            onPower: () => () => undefined,
        };
        raw.device = { handleRequests: async (requests: QaapHandoffDeviceRequest[]) => { handled.push(requests); } };
        commandCalls = [];
        unlinkedCalls = 0;
        supportCalls = [];
        raw.control = { handleCommands: (commands: unknown[], startedAt: number) => { commandCalls.push({ commands, startedAt }); } };
        raw.publisher = { noteCloudAnswer: (supported: boolean, watches: unknown[]) => { supportCalls.push({ supported, watches }); }, noteUnlinked: () => { unlinkedCalls++; } };
        poller = raw as unknown as TestPoller;
    });

    const body = (value: unknown, status = 200): QaapCloudHandoffTransportResponse => ({ status, body: Buffer.from(JSON.stringify(value)) });

    it('keeps firstTurn as a boolean: true for a new task started on another device, false (or absent) otherwise', async () => {
        answers.push(body({ requests: [{ ...request('first'), firstTurn: true, continuation: true }, { ...request('plain'), firstTurn: 'yes' }, request('old')] }));
        const brought = await poller.pollOnce();
        expect(brought.map(item => [item.conversationId, item.firstTurn])).to.deep.equal([['first', true], ['plain', false], ['old', false]]);
        expect(handled[0].map(item => item.firstTurn)).to.deep.equal([true, false, false]);
    });

    it('long-polls the cloud with a 25 s wait and hands what it brings to the device service', async () => {
        answers.push(body({ requests: [request('c1'), { nonsense: true }, request('c2')] }));
        const requests = await poller.pollOnce();
        expect(requests.map(item => item.conversationId)).to.deep.equal(['c1', 'c2']);
        expect(sent[0]).to.include({ method: 'GET', path: `${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=25&remote=1` });
        expect(sent[0].timeoutMs).to.be.greaterThan(25_000);
        await new Promise(resolve => setImmediate(resolve));
        expect(handled).to.have.length(1);
        expect(handled[0].map(item => item.conversationId)).to.deep.equal(['c1', 'c2']);
        // An empty answer (the 25 s ran out) hands nothing over.
        answers.push(body({ requests: [] }));
        expect(await poller.pollOnce()).to.deep.equal([]);
        expect(handled).to.have.length(1);
    });

    it('takes remote commands and watches only from a cloud that answers remote=1, with the poll start time', async () => {
        const command = { id: 'cmd-1', seq: 1, conversationId: 'c1', epoch: 3, kind: 'message', message: 'go on', expiresInMs: 30_000 };
        answers.push(body({ requests: [], remote: 1, commands: [command, { id: 'bad', kind: 'message' }], watch: [{ conversationId: 'c1', epoch: 3, ttlMs: 75_000 }, { nonsense: true }] }));
        const before = Date.now();
        await poller.pollOnce();
        expect(commandCalls).to.have.length(1);
        expect(commandCalls[0].commands).to.deep.equal([command]);
        expect(commandCalls[0].startedAt).to.be.within(before, Date.now());
        expect(supportCalls).to.deep.equal([{ supported: true, watches: [{ conversationId: 'c1', epoch: 3, ttlMs: 75_000 }] }]);
        expect(poller.cloudSupportsRemote()).to.equal(true);
    });

    it('an older cloud without remote=1 gives no commands: the publisher is told it is not supported', async () => {
        answers.push(body({ requests: [], commands: [{ id: 'cmd-1', seq: 1, conversationId: 'c1', epoch: 3, kind: 'stop', expiresInMs: 1000 }] }));
        await poller.pollOnce();
        expect(commandCalls).to.be.empty;
        expect(supportCalls).to.deep.equal([{ supported: false, watches: [] }]);
        expect(poller.cloudSupportsRemote()).to.equal(false);
    });

    it('treats a refusal or a dropped connection as a failure to back off from, not as an empty answer', async () => {
        answers.push(body({ error: 'not_linked' }, 401));
        await poller.pollOnce().then(() => expect.fail('expected a refusal'), error => expect((error as QaapHandoffError).code).to.equal('not_linked'));
        expect(unlinkedCalls, 'the phone loses control of what it sent here').to.equal(1);
        answers.push(body({}, 502));
        await poller.pollOnce().then(() => expect.fail('expected a failure'), error => expect((error as QaapHandoffError).code).to.equal('cloud_unreachable'));
        answers.push(new Error('socket hang up'));
        await poller.pollOnce().then(() => expect.fail('expected a failure'), error => expect((error as Error).message).to.equal('socket hang up'));
    });

    it('polls only while linked, backs off after failures, and stops polling while the computer sleeps', async () => {
        linked = false;
        const slept: number[] = [];
        let rounds = 0;
        (poller as unknown as { sleep(ms: number): Promise<void> }).sleep = async (ms: number) => {
            slept.push(ms);
            rounds++;
            if (rounds === 1) {
                linked = true;
                answers.push(new Error('offline'), new Error('offline'), body({ requests: [] }));
            }
            if (rounds === 3) {
                poller.onPower('suspend');
            }
            if (rounds === 4) {
                poller.onPower('resume');
            }
        };
        const send = (poller as unknown as { transport: { send(req: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> } }).transport.send;
        (poller as unknown as { transport: { send: unknown } }).transport.send = async (req: QaapCloudHandoffTransportRequest) => {
            try {
                return await send(req);
            } finally {
                if (sent.length >= 3) {
                    poller.stop();
                }
            }
        };
        poller.setRunning(true);
        await poller.loopOnce();
        // not linked → 60 s; two failures → 5 s, 10 s; asleep → polls nothing, wakes after resume.
        expect(slept.slice(0, 4)).to.deep.equal([60_000, 5_000, 10_000, 1_000]);
        expect(unlinkedCalls, 'an unlink on this computer, not a failed poll').to.equal(1);
        expect(sent).to.have.length(3);
        expect(poller.pausedFlag()).to.equal(false);
    });

    /** Runs one loop round with the given status answers, then stops the loop after the first poll (or at the first sleep). */
    async function loopRound(answers: Array<{ linked: boolean; unknown?: true }>): Promise<{ slept: number[]; polls: number }> {
        statusAnswers.push(...answers);
        const slept: number[] = [];
        (poller as unknown as { sleep(ms: number): Promise<void> }).sleep = async (ms: number) => {
            slept.push(ms);
            poller.stop();
        };
        const transport = (poller as unknown as { transport: { send(req: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> } }).transport;
        const send = transport.send;
        transport.send = async (req: QaapCloudHandoffTransportRequest) => {
            try {
                return await send(req);
            } finally {
                poller.stop();
            }
        };
        poller.setRunning(true);
        await poller.loopOnce();
        return { slept, polls: sent.length };
    }

    it('keeps the markers while the link cannot be read twice (keychain prompt), and waits for the normal retry', async () => {
        const { slept, polls } = await loopRound([{ linked: false, unknown: true }, { linked: false, unknown: true }]);
        expect(unlinkedCalls, 'an unknown answer is not an unlink').to.equal(0);
        expect(slept).to.deep.equal([60_000]);
        expect(polls).to.equal(0);
        expect((poller as unknown as { lastLogged: string }).lastLogged).to.contain('macOS may be asking for keychain permission');
    });

    it('polls again without a restart once the link can be read again', async () => {
        statusAnswers.push({ linked: false, unknown: true }, { linked: false, unknown: true });
        const slept: number[] = [];
        (poller as unknown as { sleep(ms: number): Promise<void> }).sleep = async (ms: number) => {
            slept.push(ms);
            // The main process answers linked from now on (the user answered the keychain prompt).
            linked = true;
        };
        const transport = (poller as unknown as { transport: { send(req: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> } }).transport;
        const send = transport.send;
        transport.send = async (req: QaapCloudHandoffTransportRequest) => {
            try {
                return await send(req);
            } finally {
                poller.stop();
            }
        };
        poller.setRunning(true);
        await poller.loopOnce();
        expect(slept).to.deep.equal([60_000]);
        expect(sent).to.have.length(1);
        expect(unlinkedCalls).to.equal(0);
    });

    it('unlinks only on two definite "not linked" answers, not when one of them is unknown', async () => {
        await loopRound([{ linked: false, unknown: true }, { linked: false }]);
        expect(unlinkedCalls).to.equal(0);
        await loopRound([{ linked: false }, { linked: false, unknown: true }]);
        expect(unlinkedCalls).to.equal(0);
        await loopRound([{ linked: false }, { linked: false }]);
        expect(unlinkedCalls, 'a definite not linked, asked twice, unlinks as before').to.equal(1);
    });

    it('does nothing outside the desktop runtime or with the handoff off', () => {
        const saved = { flag: process.env.QAAP_CLOUD_HANDOFF, desktop: process.env.QAAP_DESKTOP };
        try {
            process.env.QAAP_CLOUD_HANDOFF = '1';
            delete process.env.QAAP_DESKTOP;
            poller.onStart();
            expect(poller.runningFlag()).to.equal(false);
            process.env.QAAP_DESKTOP = '1';
            process.env.QAAP_CLOUD_HANDOFF = '0';
            poller.onStart();
            expect(poller.runningFlag()).to.equal(false);
        } finally {
            for (const [key, value] of [['QAAP_CLOUD_HANDOFF', saved.flag], ['QAAP_DESKTOP', saved.desktop]] as const) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });
});
