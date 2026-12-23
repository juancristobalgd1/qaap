// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Remote live control from end to end (`doc/qaap-remote-live-control.md`): phone → control plane → tenant and computer → back.
// Real here: both HTTP servers, the endpoint in both roles, the auth guard, sessions, link tokens and tenant assertions, the
// mailbox, the tenant's service, both conversation stores, and on the computer the poller, the device handoff, the desktop client,
// the remote control and the live publisher. Faked: git runs on local repositories, the agent process is a recorder, and the
// Electron bridge is a `fetch` that adds the link token.

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { json } from 'body-parser';
import * as express from '@theia/core/shared/express';
import { isQaapHandoffTransferRoute, qaapHandoffSendToDevicePath } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { qaapRemoteAuthorizePath, qaapRemoteCommandPath } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapApiTokenStore } from '@theia/qaap-shared-core/lib/node/qaap-api-token-store';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapHandoffLinkStore } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-store';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAutoCloudHandoffService } from './qaap-auto-cloud-handoff-service';
import { QaapCloudHandoffDesktopClient } from './qaap-cloud-handoff-desktop-client';
import type { QaapCloudHandoffTransport, QaapCloudHandoffTransportRequest, QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import { QaapDeviceHandoffService } from './qaap-device-handoff-service';
import { QaapDeviceRequestPoller } from './qaap-device-request-poller';
import { QaapHandoffConversationEndpoint } from './qaap-handoff-conversation-endpoint';
import { QaapHandoffConversationService } from './qaap-handoff-conversation-service';
import { QaapHandoffDeviceBroker } from './qaap-handoff-device-broker';
import { QaapLocalHandoffEndpoint } from './qaap-local-handoff-endpoint';
import { QaapRemoteControlService } from './qaap-remote-control-service';
import { QaapRemoteLivePublisher } from './qaap-remote-live-publisher';
import { configureRepo, createHandoffSpecRepos, FakeHandoffStore, FakeWorktrees, git, type QaapHandoffSpecRepos } from './test/qaap-handoff-fakes';

const SECRET = 's'.repeat(48);
const ENV_KEYS = ['QAAP_CLOUD_HANDOFF', 'QAAP_REMOTE_CONTROL', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_TENANT_BACKEND_SECRET', 'QAAP_TENANT_LOGIN', 'QAAP_DESKTOP',
    'QAAP_REPOS_ROOT', 'QAAP_AUTH_STORE_PATH', 'QAAP_SQLITE_STORE_PATH', 'QAAP_OAUTH_PUBLIC_URL'] as const;
const FAKE_TOKEN = `ghp_${'A1b2'.repeat(9)}`;

/** The agent process: records what it is asked to run; the spec writes its output and ends it. */
class FakeAgentRunner extends QaapAgentTaskRunner {
    readonly started: Array<{ readonly task: QaapAgentTask; readonly request: QaapCreateAgentTaskRequest }> = [];
    readonly stopped: string[] = [];
    protected readonly logs = new Map<string, string>();

    constructor(protected readonly prefix: string) {
        super();
    }

    override normalizeAgentId(token: string | undefined): string | undefined {
        return token?.trim().toLowerCase() === 'claude' ? 'claude' : undefined;
    }

    override create(request: QaapCreateAgentTaskRequest): QaapAgentTask {
        const task = { id: `${this.prefix}-task-${this.started.length + 1}`, state: 'running', cwd: request.cwd, createdAt: Date.now() } as unknown as QaapAgentTask;
        this.started.push({ task, request });
        return task;
    }

    /** Prints one assistant text the way Claude Code streams it (one JSON line). */
    print(index: number, text: string): void {
        const { task } = this.started[index];
        const chunk = `${JSON.stringify({ type: 'assistant', message: { id: `msg-${index}`, role: 'assistant', content: [{ type: 'text', text }] } })}\n`;
        this.logs.set(task.id, (this.logs.get(task.id) ?? '') + chunk);
        this.onDidChangeTaskEmitter.fire({ type: 'output', task, chunk });
    }

    end(index: number, state: 'completed' | 'cancelled' = 'completed'): void {
        const task = { ...this.started[index].task, state, exitCode: 0, finishedAt: Date.now() } as unknown as QaapAgentTask;
        this.onDidChangeTaskEmitter.fire({ type: state, task });
    }

    override cancel(id: string): QaapAgentTask | undefined {
        this.stopped.push(id);
        const index = this.started.findIndex(entry => entry.task.id === id);
        if (index >= 0) {
            this.end(index, 'cancelled');
        }
        return undefined;
    }

    override list(): QaapAgentTask[] {
        return [];
    }

    override async detail(id: string): ReturnType<QaapAgentTaskRunner['detail']> {
        const found = this.started.find(entry => entry.task.id === id);
        return found ? { ...found.task, log: this.logs.get(id) ?? '' } as never : undefined;
    }

    override listPendingQaiqControlRequests(): never[] {
        return [];
    }

    public override async persist(): Promise<void> { /* nothing on disk */ }
}

/** The real store without a disk, with git on local repositories. */
class IntegrationStore extends QaapAgentConversationStore {
    protected readonly localGit = new FakeHandoffStore();

    boot(runner: FakeAgentRunner): this {
        Object.assign(this, { taskRunner: runner, tenantSpawn: this.localGit.tenantSpawn });
        this.init();
        return this;
    }

    override async persist(): Promise<void> { /* nothing on disk */ }
    override schedulePersist(): void { /* nothing on disk */ }
    override flushPersist(): void { /* nothing on disk */ }
    override async restoreFromDisk(): Promise<void> { /* starts empty */ }
    override startTurnWatchdog(): void { /* no timer */ }
    override captureGitSha(): string | undefined {
        return undefined;
    }
    override async captureCheckpoint(): Promise<undefined> {
        return undefined;
    }
    override mutatingGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, input?: string | Buffer): ReturnType<QaapAgentConversationStore['mutatingGit']> {
        return this.localGit.mutatingGit(cwd, args, env, timeoutMs, input) as ReturnType<QaapAgentConversationStore['mutatingGit']>;
    }
    override mutatingGitBuffer(cwd: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv): ReturnType<QaapAgentConversationStore['mutatingGitBuffer']> {
        return this.localGit.mutatingGitBuffer(cwd, args, timeoutMs, env) as ReturnType<QaapAgentConversationStore['mutatingGitBuffer']>;
    }
    override buildTaskCreateRequest(conv: QaapAgentConversation): QaapCreateAgentTaskRequest {
        const last = [...conv.messages].reverse().find(message => message.role === 'user');
        return { cwd: conv.cwd, prompt: last?.content ?? '', agent: conv.agentId, autoApprove: conv.autoApprove } as unknown as QaapCreateAgentTaskRequest;
    }
}

class SpecDesktopClient extends QaapCloudHandoffDesktopClient {
    bare = '';
    protected override cloneUrl(): string {
        return this.bare;
    }
    protected override async cloneRepository(owner: string, repo: string, target: string): Promise<void> {
        await super.cloneRepository(owner, repo, target);
        configureRepo(target);
        git(target, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
    }
}

/** The real automatic handoff; the spec runs its passes by hand and moves its clock (the cloud keeps the real one). */
class SpecAutoHandoff extends QaapAutoCloudHandoffService {
    aheadMs = 0;
    protected override now(): number {
        return Date.now() + this.aheadMs;
    }
    protected override scheduleInterval(): unknown {
        return {};
    }
    protected override cancelInterval(): void { /* no timer */ }
    protected override isServed(): boolean {
        return true;
    }
    protected override log(): void { /* quiet */ }
    isArmed(id: string): boolean {
        return this.armed.has(id);
    }
}

function listen(server: http.Server): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function close(server: http.Server): Promise<void> {
    return new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}

async function until(what: string, condition: () => boolean, timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting: ${what}`);
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
let commandCount = 0;
const newCommandId = (): string => `0a1b2c3d-0000-4000-8000-${String(++commandCount).padStart(12, '0')}`;

describe('Remote control end to end (phone, control plane, tenant, computer)', function (): void {
    this.timeout(60_000);
    const ID = 'conv-remote-1';
    let savedEnv: Array<readonly [string, string | undefined]>;
    let repos: QaapHandoffSpecRepos;
    let tenantServer: http.Server;
    let controlPlane: http.Server;
    let url: string;
    let broker: QaapHandoffDeviceBroker;
    let links: QaapHandoffLinkStore;
    let cloudService: QaapHandoffConversationService;
    let cloudStore: IntegrationStore;
    let cloudAgent: FakeAgentRunner;
    let pcStore: IntegrationStore;
    let pcAgent: FakeAgentRunner;
    let poller: QaapDeviceRequestPoller;
    let publisher: QaapRemoteLivePublisher;
    let client: SpecDesktopClient;
    let aliceCookie: string;
    let bobCookie: string;
    let token: string;
    let deviceId: string;
    let accepting: boolean;
    let auto: SpecAutoHandoff;
    /** The computer's requests for the automatic handoff do not get through. */
    let leaseRequestsFail: boolean;
    let livePushes: Array<{ readonly path: string; readonly status: number; readonly body: string }>;

    /** Both roles live in one process and read the environment, always before their first await: the tenant's is set only for that. */
    function asTenant<T>(action: () => T): T {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_BACKEND_SECRET = SECRET;
        process.env.QAAP_TENANT_LOGIN = 'alice';
        try {
            return action();
        } finally {
            delete process.env.QAAP_TENANT_BACKEND_MODE;
            delete process.env.QAAP_TENANT_BACKEND_SECRET;
            delete process.env.QAAP_TENANT_LOGIN;
        }
    }

    function linkDevice(login: string): { readonly token: string; readonly id: string } {
        const started = links.start('MacBook')!;
        links.approve(started.userCode, login);
        const outcome = links.poll(started.deviceCode);
        if (outcome.kind !== 'token') {
            throw new Error('the link was not issued');
        }
        return { token: outcome.token, id: links.resolveToken(outcome.token)!.id };
    }

    const phone = (body: object, options: { readonly cookie?: string; readonly headers?: Record<string, string>; readonly path?: string } = {}): Promise<Response> =>
        fetch(`${url}${options.path ?? qaapRemoteCommandPath(ID)}`, {
            method: 'POST',
            headers: { cookie: options.cookie ?? aliceCookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...options.headers },
            body: JSON.stringify(body),
        });
    const say = (message: string, commandId = newCommandId()): Promise<Response> => phone({ commandId, kind: 'message', message });
    const cloudCopy = (): QaapAgentConversation => cloudStore.conversations.get(ID)!;
    const pcCopy = (): QaapAgentConversation => pcStore.conversations.get(ID)!;
    const cloudText = (): string => JSON.stringify(cloudCopy().messages);

    beforeEach(async () => {
        savedEnv = ENV_KEYS.map(key => [key, process.env[key]] as const);
        for (const key of ENV_KEYS) {
            delete process.env[key];
        }
        repos = createHandoffSpecRepos('qaap-remote-e2e-');
        git(repos.cloud, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_REPOS_ROOT = path.join(repos.root, 'repos');
        process.env.QAAP_AUTH_STORE_PATH = path.join(repos.root, 'auth', 'sessions.json');
        fs.mkdirSync(path.join(repos.root, 'auth'), { recursive: true });
        accepting = true;
        livePushes = [];
        leaseRequestsFail = false;

        // The tenant: its own guard (no sessions, no link tokens), store and service.
        cloudAgent = new FakeAgentRunner('cloud');
        cloudStore = new IntegrationStore().boot(cloudAgent);
        cloudService = new QaapHandoffConversationService();
        const tenantGuard = new QaapGithubAuthGuard();
        tenantGuard.logSecurityEvent = () => undefined;
        Object.assign(cloudService, { store: cloudStore, worktrees: new FakeWorktrees(repos.root), auth: tenantGuard });
        const tenantEndpoint = new QaapHandoffConversationEndpoint();
        Object.assign(tenantEndpoint, { auth: tenantGuard, service: cloudService });
        const tenantApp = express();
        tenantEndpoint.configure(tenantApp);
        tenantServer = http.createServer((req, res) => asTenant(() => tenantApp(req, res)));
        const tenantPort = await listen(tenantServer);

        // The control plane: sessions, link tokens and the mailbox. It never runs the service.
        const sessions = new QaapGithubSessionStore();
        links = new QaapHandoffLinkStore();
        const guard = new QaapGithubAuthGuard();
        guard.logSecurityEvent = () => undefined;
        Object.assign(guard, { sessions, apiTokens: new QaapApiTokenStore(), handoffLinks: links });
        const cookieOf = (login: string): string =>
            `qaap_sid=${encodeURIComponent(sessions.createSession({ accessToken: `gh-${login}`, user: { provider: 'github', login, name: login } }))}`;
        aliceCookie = cookieOf('alice');
        bobCookie = cookieOf('bob');
        broker = new QaapHandoffDeviceBroker();
        const endpoint = new QaapHandoffConversationEndpoint();
        Object.assign(endpoint, {
            auth: guard, sessions, links, broker, service: { stop: () => undefined },
            docker: {
                isBackendPerTenantEnabled: () => true,
                ensureTenantBackend: async (login: string) => ({ host: '127.0.0.1', port: tenantPort, tenantLogin: login, containerId: 'c', containerName: 'n' }),
                getTenantBackendAssertionSecret: () => SECRET,
            },
        });
        const app = express();
        app.use(json());
        endpoint.configure(app);
        controlPlane = http.createServer(app);
        url = `http://127.0.0.1:${await listen(controlPlane)}`;
        ({ token, id: deviceId } = linkDevice('alice'));

        // The computer.
        const transport: QaapCloudHandoffTransport = {
            status: async () => ({ linked: true }),
            send: async (request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> => {
                expect(isQaapHandoffTransferRoute(request.method, request.path), request.path).to.equal(true);
                if (leaseRequestsFail && /\/(heartbeat|lease|mirror)$/.test(request.path)) {
                    throw new Error('fetch failed');
                }
                const response = await fetch(`${url}${request.path}`, {
                    method: request.method,
                    headers: { authorization: `Bearer ${token}`, ...(request.contentType ? { 'content-type': request.contentType } : {}) },
                    ...(request.body ? { body: new Uint8Array(request.body) } : {}),
                });
                const body = Buffer.from(await response.arrayBuffer());
                if (request.path.endsWith('/device-live')) {
                    livePushes.push({ path: request.path, status: response.status, body: request.body!.toString('utf8') });
                }
                return { status: response.status, body };
            },
        };
        pcAgent = new FakeAgentRunner('pc');
        pcStore = new IntegrationStore().boot(pcAgent);
        const settings = { get: () => ({ enabled: false, acceptRemoteTasks: accepting }) };
        client = new SpecDesktopClient();
        client.bare = repos.bare;
        Object.assign(client, { store: pcStore, worktrees: new FakeWorktrees(repos.root), transport });
        const device = new QaapDeviceHandoffService();
        Object.assign(device, { store: pcStore, client, settings });
        const control = new QaapRemoteControlService();
        Object.assign(control, { store: pcStore, settings, transport });
        publisher = new QaapRemoteLivePublisher();
        Object.assign(publisher, { store: pcStore, control, transport, taskRunner: pcAgent, askBroker: { count: () => 0 } });
        poller = new QaapDeviceRequestPoller();
        Object.assign(poller, { transport, device, control, publisher });
        auto = new SpecAutoHandoff();
        Object.assign(auto, { store: pcStore, client, transport, settingsStore: { get: () => ({ enabled: true, acceptRemoteTasks: accepting }) } });
        publisher.start();
        poller.start();
        await until('the computer is online and says it takes commands', () => broker.isCapable('alice', deviceId));

        // A new, empty task in the cloud, asked to run on the computer from the phone.
        const now = Date.now();
        cloudStore.upsertHandoffConversation({
            id: ID, cwd: repos.cloud, agentId: 'claude', title: 'Count', status: 'idle', createdAt: now, updatedAt: now, ownerLogin: 'alice', messages: [], autoApprove: false,
        });
        const sent = await phone({ deviceId, start: { message: 'count to 3' } }, { path: qaapHandoffSendToDevicePath(ID) });
        expect(sent.status, await sent.clone().text()).to.equal(200);
        await until('the first turn starts on the computer', () => pcAgent.started.length > 0);
        await until('the running state reaches the tenant copy', () => cloudCopy().handoff?.live?.running === true);
    });

    afterEach(async () => {
        auto.stop();
        poller.stop();
        publisher.stop();
        broker.stop();
        cloudService.stop();
        for (const store of [cloudStore, pcStore]) {
            (store.sseBatcher as unknown as { flush(): void }).flush();
        }
        await close(controlPlane);
        await close(tenantServer);
        QaapSqliteConnectionRegistry.shared.closeUnder(repos.root);
        for (const [key, value] of savedEnv) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        repos.cleanup();
    });

    async function finishFirstTurn(): Promise<void> {
        pcAgent.print(0, 'one two three');
        pcAgent.end(0);
        await until('the turn ends on the computer', () => pcCopy().status === 'idle');
        await until('the end reaches the tenant copy', () => cloudCopy().handoff?.live?.running === false);
    }

    it('runs the first turn once, shows it live, runs a follow-up exactly once and stops, always on the computer only', async () => {
        expect(pcAgent.started.map(entry => entry.request.prompt)).to.deep.equal(['count to 3']);
        expect(pcAgent.started[0].request.autoApprove, 'the permission chosen on the phone').to.equal(false);
        expect(pcCopy().remoteControl).to.not.equal(undefined);
        expect(cloudCopy().status, 'the cloud copy is a view: never streaming').to.equal('idle');

        // The phone opens the transcript: output arrives while the turn runs, redacted.
        expect((await phone({ commandId: newCommandId(), kind: 'watch' })).status).to.equal(204);
        pcAgent.print(0, `one two\nfound ${FAKE_TOKEN}\n`);
        await until('the output is in the computer\'s transcript', () => JSON.stringify(pcCopy().messages).includes('one two'));
        await until('live output reaches the tenant copy', () => cloudText().includes('one two'));
        expect(cloudText()).to.not.include(FAKE_TOKEN);
        expect(livePushes.some(push => push.body.includes(FAKE_TOKEN)), 'the token never leaves the computer').to.equal(false);
        expect(cloudCopy().handoff!.live!.running).to.equal(true);
        await finishFirstTurn();

        // A follow-up, repeated with the same id: one turn, the same answer.
        const commandId = newCommandId();
        const answers = await Promise.all([say('@shell now to 5', commandId), say('@shell now to 5', commandId)]);
        for (const answer of [...answers, await say('@shell now to 5', commandId)]) {
            expect(answer.status).to.equal(200);
            expect(await answer.json()).to.deep.equal({ outcome: 'accepted' });
        }
        expect((await say('other text, same id', commandId)).status).to.equal(400);
        expect(pcAgent.started).to.have.length(2);
        expect(pcAgent.started[1].request, 'neither the agent nor the approval changes').to.include({ prompt: '@shell now to 5', agent: 'claude', autoApprove: false });
        await until('the follow-up reaches the tenant copy', () => cloudCopy().messages.some(message => message.clientMessageId === `remote-${commandId}`));
        expect(cloudCopy().messages.filter(message => message.clientMessageId === `remote-${commandId}`)).to.have.length(1);

        // Stop, then a message after it, which starts a turn.
        const stopped = await phone({ commandId: newCommandId(), kind: 'stop' });
        expect(await stopped.json()).to.deep.equal({ outcome: 'stopped' });
        expect(pcAgent.stopped).to.deep.equal([pcAgent.started[1].task.id]);
        await until('the stop reaches the tenant copy', () => cloudCopy().handoff!.live!.running === false);
        expect(await (await say('go on')).json()).to.deep.equal({ outcome: 'accepted' });
        expect(pcAgent.started).to.have.length(3);

        // Nothing ever ran in the cloud, and the copy there cannot start a turn.
        expect(cloudAgent.started).to.deep.equal([]);
        expect(() => asTenant(() => cloudStore.postUserMessage(ID, 'run here'))).to.throw();
        expect(cloudAgent.started).to.deep.equal([]);
    });

    describe('with the automatic handoff on', () => {
        const PC_TURNS = (): Array<string | undefined> => pcAgent.started.map(entry => entry.request.prompt);

        beforeEach(async () => {
            Object.assign(cloudService, { resolveRepository: async () => repos.cloud, fetchBase: async () => undefined });
            expect((await phone({ commandId: newCommandId(), kind: 'watch' })).status).to.equal(204);
            await auto.tick();
            expect(auto.isArmed(ID)).to.equal(true);
            expect(cloudCopy().handoff).to.include({ state: 'local', epoch: 1 });
            expect(cloudCopy().handoff!.armedUntil).to.be.a('number');
        });

        it('a message queued on the computer shows as one queued row on the phone, runs once, and leaves no row behind', async () => {
            // A first output, so the next mirror has something new to upload: it carries the queue too.
            pcAgent.print(0, 'one');
            const commandId = newCommandId();
            expect(await (await say('and then to 5', commandId)).json()).to.deep.equal({ outcome: 'accepted' });
            expect(pcCopy().pendingUserMessages).to.have.length(1);
            auto.aheadMs = 25_000;
            await auto.tick();
            await until('the queued message shows on the phone', () => cloudCopy().pendingUserMessages?.length === 1);
            expect(cloudCopy().pendingUserMessages![0]).to.deep.include({ content: 'and then to 5', clientMessageId: `remote-${commandId}` });

            pcAgent.end(0);
            await until('the queued message runs on the computer', () => pcAgent.started.length === 2);
            await until('it is in the tenant copy', () => cloudCopy().messages.some(message => message.clientMessageId === `remote-${commandId}`));
            pcAgent.print(1, 'five');
            pcAgent.end(1);
            await until('the end reaches the tenant copy', () => cloudCopy().handoff?.live?.running === false && cloudText().includes('five'));
            expect(cloudCopy().pendingUserMessages).to.equal(undefined);
            expect(PC_TURNS()).to.deep.equal(['count to 3', 'and then to 5']);
            expect(cloudAgent.started).to.deep.equal([]);
        });

        it('a minute without heartbeats does not stop the turn: no cancel, no message, and the phone sees the answer', async () => {
            leaseRequestsFail = true;
            for (let seconds = 16; seconds <= 66; seconds += 5) {
                auto.aheadMs = seconds * 1_000;
                await auto.tick();
            }
            leaseRequestsFail = false;
            auto.aheadMs = 71_000;
            await auto.tick();
            expect(pcAgent.stopped).to.deep.equal([]);
            pcAgent.print(0, 'PONG');
            await until('the answer reaches the tenant copy while the turn runs', () => cloudText().includes('PONG') && cloudCopy().handoff!.live!.running);
            await finishFirstTurn();
            await auto.tick();
            expect(auto.isArmed(ID)).to.equal(false);
            expect(PC_TURNS()).to.deep.equal(['count to 3']);
            expect(cloudText()).to.not.include('run_cancelled');
            expect(cloudAgent.started).to.deep.equal([]);
        });

        it('timers ten minutes late do not stop the turn while the cloud still says the lease is the computer\'s', async () => {
            auto.aheadMs = 10 * 60_000;
            await auto.tick();
            expect(pcAgent.stopped).to.deep.equal([]);
            expect(pcCopy().status).to.equal('streaming');
            expect(auto.isArmed(ID)).to.equal(true);
        });

        it('a lease that really ran out stops the turn; it goes on here with a message that claims no sleep, and the phone follows it', async () => {
            leaseRequestsFail = true;
            auto.aheadMs = 170_000;
            await auto.tick();
            expect(pcAgent.stopped).to.have.length(1);
            expect(pcCopy().handoff).to.include({ state: 'moving' });
            leaseRequestsFail = false;
            await auto.tick();
            await until('the turn goes on here', () => pcAgent.started.length === 2);
            expect(PC_TURNS()[1]).to.match(/lost contact with Qaaq cloud/).and.not.match(/sleep/);
            expect(pcCopy().remoteControl, 'the phone still controls it').to.not.equal(undefined);
            pcAgent.print(1, 'going on');
            await until('the phone follows the new turn', () => cloudText().includes('going on'));
            expect(cloudAgent.started).to.deep.equal([]);
        });
    });

    it('refuses another user, a link token, another site and a direct authorization, and runs nothing', async () => {
        const body = { commandId: newCommandId(), kind: 'message', message: 'rm -rf' };
        expect((await phone(body, { cookie: bobCookie })).status).to.not.equal(200);
        expect((await phone(body, { cookie: '' })).status).to.equal(401);
        expect((await phone(body, { headers: { authorization: `Bearer ${token}` } })).status).to.equal(403);
        expect((await phone(body, { headers: { 'sec-fetch-site': 'cross-site', origin: 'null' } })).status).to.equal(403);
        expect((await phone({}, { path: qaapRemoteAuthorizePath(ID) })).status).to.equal(404);
        expect((await fetch(`http://127.0.0.1:${(tenantServer.address() as AddressInfo).port}${qaapRemoteAuthorizePath(ID)}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        })).status, 'the tenant answers only the control plane').to.equal(401);
        expect(pcAgent.started).to.have.length(1);
    });

    it('refuses while the computer\'s switch is off, and tells the phone the view stopped', async () => {
        await finishFirstTurn();
        accepting = false;
        expect(await (await say('more')).json()).to.deep.equal({ outcome: 'refused', reason: 'declined' });
        expect(await (await phone({ commandId: newCommandId(), kind: 'stop' })).json()).to.deep.equal({ outcome: 'refused', reason: 'declined' });
        expect(pcAgent.started).to.have.length(1);
        // The next answer of the poll (here: a new watch) makes the publisher look at the switch again.
        await phone({ commandId: newCommandId(), kind: 'watch' });
        await until('the view says off', () => cloudCopy().handoff!.live!.off === true);
    });

    it('a fork made on the computer is never published', async () => {
        await finishFirstTurn();
        const fork = pcStore.fork(ID)!;
        pcStore.postUserMessage(fork.id, 'private work');
        await phone({ commandId: newCommandId(), kind: 'watch' });
        await pause(300);
        expect(livePushes.filter(push => push.path.includes(fork.id) || push.body.includes('private work'))).to.deep.equal([]);
    });

    it('after a manual move to the cloud and back, the phone no longer controls the task', async () => {
        await finishFirstTurn();
        // The routes the window calls, without their HTTP shell (checked in their own spec).
        const local = new QaapLocalHandoffEndpoint();
        Object.assign(local, { store: pcStore });
        Object.assign(cloudService, { resolveRepository: async () => repos.cloud, fetchBase: async () => undefined });
        await client.moveToCloud(ID);
        local['endRemoteControl'](ID);
        expect(cloudCopy().handoff).to.include({ state: 'cloud' });
        expect((await say('in between')).status).to.equal(409);
        await client.bringBack(ID);
        local['endRemoteControl'](ID);
        expect(pcCopy().handoff).to.include({ state: 'local' });
        expect((await say('and now')).status, 'the cloud refuses').to.equal(409);
        // A cloud that authorizes it anyway is refused by the computer.
        cloudStore.updateHandoffConversation(ID, conv => ({ ...conv, handoff: { ...conv.handoff!, movedToDevice: { deviceId, at: 1 } } }));
        expect(await (await say('forged')).json()).to.deep.equal({ outcome: 'refused', reason: 'not_controllable' });
        expect(pcAgent.started).to.have.length(1);
    });

    it('unlinking refuses at once, and linking the computer to another account neither publishes nor obeys', async () => {
        await finishFirstTurn();
        links.revoke('alice', deviceId);
        broker.forget('alice', deviceId);
        expect((await say('still there?')).status).to.equal(404);
        await until('the computer drops the marker', () => pcCopy().remoteControl === undefined);
        const before = livePushes.length;
        ({ token, id: deviceId } = linkDevice('bob'));
        poller.stop();
        poller.start();
        await until('the computer is online for the other account', () => broker.isCapable('bob', deviceId));
        await pause(300);
        expect(livePushes).to.have.length(before);
        expect(pcAgent.started).to.have.length(1);
    });
});
