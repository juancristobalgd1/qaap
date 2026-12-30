// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type * as Dockerode from 'dockerode';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapTenantBackendProxyContribution } from './qaap-tenant-backend-proxy';
import { QaapTenantBackendImageRefresher } from './qaap-tenant-backend-refresher';
import { QaapFakeTenantDocker, QaapFakeTenantRuntimeStore, useQaapFakeTenantEnvironment } from './test/qaap-fake-tenant-docker';

const OWNER = 'alice';
const HOUR = 60 * 60 * 1000;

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
    const openStream = async (path: string): Promise<void> => {
        const response = await fetch(`${origin}${path}`, { signal: page.signal });
        await response.body!.getReader().read();
    };

    beforeEach(async () => {
        console.info = console.warn = () => undefined;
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
