// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type * as Dockerode from 'dockerode';
import * as fs from 'node:fs';
import * as http from 'http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'net';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { QAAP_CONVERSATION_LEGACY_NAMESPACE, QAAP_CONVERSATION_ROWS_NAMESPACE, conversationRowKey } from './qaap-agent-conversation-store-rows';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapTenantBackendProxyContribution } from './qaap-tenant-backend-proxy';
import { QaapTenantBackendImageRefresher } from './qaap-tenant-backend-refresher';
import { QaapFakeTenantDocker, QaapFakeTenantRuntimeStore, useQaapFakeTenantEnvironment } from './test/qaap-fake-tenant-docker';

const OWNER = 'alice';
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/** Real proxy, activity tracker, refresher and orchestrator, over HTTP; only Docker and the tenant backend are fakes. */
describe('Limit of a kept tenant backend under an open page', () => {

    const savedConsole = { info: console.info, warn: console.warn };
    let environment: ReturnType<typeof useQaapFakeTenantEnvironment>;
    let docker: QaapFakeTenantDocker;
    let store: QaapFakeTenantRuntimeStore;
    let tracker: QaapTenantActivityTracker;
    let orchestrator: QaapDockerOrchestrator;
    let tenant: http.Server;
    let controlPlane: http.Server;
    let origin: string;
    /** How long the tenant backend takes to answer its health and busy requests. */
    let answerDelayMs: number;
    let runningTasks: number;
    let page: AbortController;
    let logs: string[];

    const inject = (instance: object, members: object): void => {
        for (const [key, value] of Object.entries(members)) {
            Object.defineProperty(instance, key, { value, writable: true });
        }
    };
    const listen = (server: http.Server): Promise<number> => new Promise(resolve =>
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

    /** A control plane without memory of its own; the runtime store survives on disk. */
    const deploy = (release: string): void => {
        process.env.QAAP_TENANT_DOCKER_IMAGE = `qaap:${release}`;
        orchestrator = new QaapDockerOrchestrator();
        inject(orchestrator, { getDocker: async () => docker as unknown as Dockerode, runtimeStore: store, docker });
        tracker = new QaapTenantActivityTracker();
        inject(tracker, { store });
    };

    const sweep = async (): Promise<void> => {
        const refresher = new QaapTenantBackendImageRefresher();
        inject(refresher, { docker: orchestrator, activity: tracker, store });
        refresher.kick();
        await refresher.whenIdle();
    };

    /** Opens a stream the way the page does and waits for its first event. */
    const openStream = async (requestPath: string): Promise<void> => {
        const response = await fetch(`${origin}${requestPath}`, { signal: page.signal });
        await response.body!.getReader().read();
    };

    beforeEach(async () => {
        logs = [];
        console.info = (line: string): void => { logs.push(line); };
        console.warn = (line: string): void => { logs.push(line); };
        environment = useQaapFakeTenantEnvironment();
        answerDelayMs = 0;
        runningTasks = 0;
        page = new AbortController();
        tenant = http.createServer((request, response) => {
            if (request.url!.includes('stream')) {
                response.writeHead(200, { 'content-type': request.url!.includes('live') ? 'text/event-stream; charset=utf-8' : 'application/octet-stream' });
                response.write('event: ready\ndata: {}\n\n');
                return;
            }
            setTimeout(() => {
                response.setHeader('set-cookie', 'theia-connection-token=t; Path=/');
                response.end(request.url!.includes('/busy') ? JSON.stringify({ busy: runningTasks > 0, runningTasks }) : '{"ready":true,"build":"b"}');
            }, answerDelayMs);
        });
        docker = new QaapFakeTenantDocker();
        docker.images.set('sha256:v1', '2026-01-01T00:00:00Z').set('sha256:v2', '2026-01-02T00:00:00Z');
        docker.port = await listen(tenant);
        store = new QaapFakeTenantRuntimeStore();
        const proxy = new QaapTenantBackendProxyContribution();
        controlPlane = http.createServer((request, response) => {
            inject(proxy, { docker: orchestrator, activity: tracker, auth: { userWorkspaceRoot: () => environment.tenantRoot, logSecurityEvent: () => undefined } });
            (proxy as unknown as { routeRequestToTenant(...args: unknown[]): Promise<void> })
                .routeRequestToTenant(request, response, OWNER, { accessToken: 'fake', user: { login: OWNER, provider: 'github', id: 1, name: 'A' } });
        });
        origin = `http://127.0.0.1:${await listen(controlPlane)}`;
        deploy('v1');
        await orchestrator.ensureTenantBackend(OWNER, environment.tenantRoot);
        deploy('v2');
        // The page after the deploy: its RPC socket and a request, which keeps the backend.
        tracker.beginOperation(OWNER, 'websocket:/socket.io/', 'websocket');
        await (await fetch(`${origin}/qaap/api/x`)).text();
        expect(docker.created).to.deep.equal(['qaap:v1']);
    });

    afterEach(async () => {
        page.abort();
        for (const server of [controlPlane, tenant]) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        environment.restore();
        Object.assign(console, savedConsole);
    });

    const pastTheLimit = (): void => { store.setState(OWNER, 'active', { staleImageSince: new Date(Date.now() - 3 * HOUR).toISOString() }); };

    it('replaces it under the event stream the Work Hub always keeps open', async () => {
        await openStream('/qaap/api/preview/live-stream');
        await sweep();
        expect(docker.created, 'before the limit').to.deep.equal(['qaap:v1']);
        pastTheLimit();
        await sweep();
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
    });

    it('does not replace it while a request is being answered or a turn runs', async () => {
        pastTheLimit();
        await openStream('/qaap/api/download-stream');
        await sweep();
        expect(docker.created, 'download').to.deep.equal(['qaap:v1']);
        page.abort();
        await new Promise(resolve => setTimeout(resolve, 50));
        runningTasks = 1;
        await sweep();
        expect(docker.created, 'turn').to.deep.equal(['qaap:v1']);
        runningTasks = 0;
        await sweep();
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
    });

    // The turn's own clock decides after the cut: a recent turn resumes, a turn past QAAP_MAX_TURN_MINUTES (180) never does.
    const capCases: Array<[string, number, boolean]> = [
        ['cuts a backend at the image-age cap and resumes a recent persisted turn after restart', 2 * MINUTE, true],
        ['cuts a backend at the image-age cap and does not resume a turn past QAAP_MAX_TURN_MINUTES after restart', 4 * HOUR, false],
    ];
    for (const [title, turnAge, resumes] of capCases) {
        it(title, async () => {
            const previousMaxTurnMinutes = process.env.QAAP_MAX_TURN_MINUTES;
            let directory: string | undefined;
            let writer: PersistedConversationStore | undefined;
            let resumedStore: PersistedConversationStore | undefined;
            try {
                process.env.QAAP_MAX_TURN_MINUTES = '180';
                const now = Date.now();
                const conversationId = `cap-turn-${turnAge}`;
                const conversation = streamingConversation(conversationId, now - turnAge);
                directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-keep-serving-turn-'));
                const databasePath = path.join(directory, 'index.sqlite');

                // Write the active turn through the current store implementation into its V2 rows.
                writer = new PersistedConversationStore(databasePath, new ResumeTaskRunner());
                await writer.restoreFromDisk();
                writer.seed(conversation);
                await writer.persist();
                expect(writer.getSqliteStoreV2().getRaw(conversationRowKey(conversation.id))).to.be.a('string');

                // staleImageSince is the image-age clock (13 h); the persisted turn has its own streaming clock,
                // so the backend is capped whatever the turn's age.
                store.setState(OWNER, 'active', { staleImageSince: new Date(now - 13 * HOUR).toISOString() });
                runningTasks = Number(writer.get(conversation.id)?.status === 'streaming');
                await sweep();
                expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
                expect(docker.removed.some(name => name.includes('qaap-backend-'))).to.be.true;
                expect(logs.some(line => line.includes('past the absolute cap: cutting 1 agent turn(s)'))).to.be.true;

                // Model a new process: flush/close every old handle, then construct a fresh store.
                writer.onStop();
                writer = undefined;
                QaapSqliteConnectionRegistry.shared.closeUnder(directory);
                resumedStore = new PersistedConversationStore(databasePath, new ResumeTaskRunner());
                await resumedStore.restoreFromDisk();
                expect(resumedStore.runner.created).to.have.length(resumes ? 1 : 0);
                const resumedCount = resumedStore.get(conversationId)?.messages.find(message => message.role === 'user')?.restartResumeCount ?? 0;
                expect(resumedCount).to.equal(resumes ? 1 : 0);
                if (resumes) {
                    expect(resumedStore.get(conversationId)?.status).to.equal('streaming');
                }
            } finally {
                if (previousMaxTurnMinutes === undefined) {
                    delete process.env.QAAP_MAX_TURN_MINUTES;
                } else {
                    process.env.QAAP_MAX_TURN_MINUTES = previousMaxTurnMinutes;
                }
                writer?.onStop();
                resumedStore?.onStop();
                if (directory) {
                    QaapSqliteConnectionRegistry.shared.closeUnder(directory);
                    fs.rmSync(directory, { recursive: true, force: true });
                }
            }
        });
    }

    it('does not lock the user out of a backend that answers too slowly for its health check', async function (): Promise<void> {
        this.timeout(15_000);
        deploy('v2');
        answerDelayMs = 2_300;
        const remove = docker.getContainer.bind(docker);
        docker.getContainer = name => {
            const container = remove(name) as { remove(): Promise<void> };
            return { ...container, remove: () => { answerDelayMs = 0; return container.remove(); } };
        };
        await orchestrator.ensureTenantBackend(OWNER, environment.tenantRoot);
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
    });
});

class ResumeTaskRunner extends QaapAgentTaskRunner {
    readonly created: QaapCreateAgentTaskRequest[] = [];
    override create(request: QaapCreateAgentTaskRequest): QaapAgentTask {
        this.created.push(request);
        return { id: `resumed-${this.created.length}`, agentId: 'qaiq' } as unknown as QaapAgentTask;
    }
    override list(): QaapAgentTask[] { return []; }
    override async persist(): Promise<void> { /* no task process is launched in this test */ }
}

class PersistedConversationStore extends QaapAgentConversationStore {
    constructor(readonly databasePath: string, readonly runner: ResumeTaskRunner) {
        super();
        (this as unknown as { sseBatcher: QaapAgentConversationSseBatcher }).sseBatcher =
            new QaapAgentConversationSseBatcher(() => undefined);
        (this as unknown as { taskRunner: QaapAgentTaskRunner }).taskRunner = runner;
    }
    override getSqliteStore(): QaapSqliteStore {
        return new QaapSqliteStore({ databasePath: this.databasePath, namespace: QAAP_CONVERSATION_LEGACY_NAMESPACE });
    }
    override getSqliteStoreV2(): QaapSqliteStore {
        return new QaapSqliteStore({ databasePath: this.databasePath, namespace: QAAP_CONVERSATION_ROWS_NAMESPACE });
    }
    override isTurnGraphEnabled(): boolean { return false; }
    override startTurnWatchdog(): void { /* this test advances recovery explicitly */ }
    override buildTaskCreateRequest(conv: QaapAgentConversation): QaapCreateAgentTaskRequest {
        return { cwd: conv.cwd, prompt: 'resumed', agent: conv.agentId } as unknown as QaapCreateAgentTaskRequest;
    }
    seed(conv: QaapAgentConversation): void {
        (this as unknown as { conversations: Map<string, QaapAgentConversation> }).conversations.set(conv.id, conv);
    }
}

function streamingConversation(id: string, startedAt: number): QaapAgentConversation {
    return {
        id,
        cwd: '/tmp/project',
        agentId: 'qaiq',
        title: 'Recent turn at backend cap',
        status: 'streaming',
        interactionModeId: 'agent',
        createdAt: startedAt,
        updatedAt: startedAt,
        messages: [
            { id: `${id}-u1`, role: 'user', content: 'continue', createdAt: startedAt, taskId: `${id}-task`, turnAgentId: 'qaiq' },
            { id: `${id}-a1`, role: 'agent', content: 'working', createdAt: startedAt + 1000, runUserMessageId: `${id}-u1` },
        ],
    };
}
