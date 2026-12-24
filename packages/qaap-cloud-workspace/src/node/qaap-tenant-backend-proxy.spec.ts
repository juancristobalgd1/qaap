// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import * as net from 'net';
import { PassThrough } from 'stream';
import { QaapTenantBackendProxyContribution } from './qaap-tenant-backend-proxy';
import { QaapFrontendStaticManifest } from './qaap-frontend-static-manifest';
import { QAAP_TENANT_BACKEND_ASSERTION_HEADER } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_AUTH_SESSION_COOKIE } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

const TARGET = {
    containerId: 'container-id',
    containerName: 'qaap-backend-alice',
    host: '127.0.0.1',
    port: 4873,
    tenantLogin: 'alice',
};

describe('QaapTenantBackendProxyContribution', () => {
    function createProxy(): QaapTenantBackendProxyContribution {
        return new QaapTenantBackendProxyContribution();
    }

    it('keeps OAuth, health and auth-session paths on the control-plane', () => {
        const proxy = createProxy() as unknown as { isControlPlanePath(url: string): boolean };
        expect(proxy.isControlPlanePath('/qaap/api/health')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/auth/session')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/auth/github/start?next=/')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/cloud/runtime/status')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/cloud/runtime/wake')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/tenant-update')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/tenant-update?x=1')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/tenant-update-other')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/client-errors')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/client-errors?x=1')).to.equal(true);
        // In-app feedback: one inbox in the control plane, never in a tenant.
        for (const route of ['', '/details', '/checkout', '/confirm-checkout', '/cancel', '/webhook', '/project-resources?repo=a/b']) {
            expect(proxy.isControlPlanePath(`/qaap/api/billing${route}`), route).to.equal(true);
        }
        expect(proxy.isControlPlanePath('/qaap/api/billing-other')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/feedback')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/feedback?x=1')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/feedback/3f2a/done')).to.equal(true);
        expect(proxy.isControlPlanePath('/QAAP/API/FEEDBACK')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/feedback-other')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/handoff/feedback')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/client-errors/extra')).to.equal(false);
        expect(proxy.isControlPlanePath('/services')).to.equal(false);
    });

    it('serves the tenant egress allowlist API from the control plane only (never proxied to a tenant backend)', () => {
        const proxy = createProxy() as unknown as { isControlPlanePath(url: string): boolean };
        expect(proxy.isControlPlanePath('/qaap/api/tenant/egress/hosts')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/tenant/egress/hosts?host=mcp.example.com')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/tenant/egress/hosts/')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/tenant/egress')).to.equal(false);
    });

    it('keeps handoff paths on the control plane in any letter case (Express routes ignore case)', () => {
        const proxy = createProxy() as unknown as { isControlPlanePath(url: string): boolean };
        expect(proxy.isControlPlanePath('/qaap/api/handoff/conversations/import')).to.equal(true);
        expect(proxy.isControlPlanePath('/QAAP/API/HANDOFF/conversations/import')).to.equal(true);
        expect(proxy.isControlPlanePath('/Qaap/Api/Handoff/Conversations/c-1/Export?x=1')).to.equal(true);
        expect(proxy.isControlPlanePath('/QAAP/API/AUTH/session')).to.equal(true);
    });

    it('serves the remote SSH server registry from the control plane only', () => {
        const proxy = createProxy() as unknown as { isControlPlanePath(url: string): boolean };
        expect(proxy.isControlPlanePath('/qaap/api/remote/ssh/hosts')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/remote/ssh/hosts?x=1')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/remote/ssh/hosts/11111111-2222-4333-8444-555555555555/key')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/remote/ssh/hosts-other')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/remote/ssh')).to.equal(false);
    });

    it('forwards the user MCP gateway API and its OAuth callback to the tenant backend (they are not control-plane paths)', () => {
        // The gateway lives in the owner's backend. The provider's redirect is a top-level GET that carries the
        // `SameSite=Lax` session cookie, so the proxy authenticates it and hands it to the tenant, where upstream's
        // state-bound `/mcp/oauth/callback` route completes the flow; the Strict `theia-connection-token` is not needed.
        const proxy = createProxy() as unknown as { isControlPlanePath(url: string): boolean };
        expect(proxy.isControlPlanePath('/mcp/oauth/callback?code=c&state=s')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/user-mcp')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/user-mcp/11111111-2222-4333-8444-555555555555/connect')).to.equal(false);
        expect(proxy.isControlPlanePath('/qaap/api/user-mcp/events')).to.equal(false);
    });

    it('keeps Web Push subscription routes on the control-plane (keys and subscriptions never reach a tenant)', () => {
        const proxy = createProxy() as unknown as { isControlPlanePath(url: string): boolean };
        expect(proxy.isControlPlanePath('/qaap/api/cloud/push/vapid')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/cloud/push/subscribe')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/cloud/push/notify?x=1')).to.equal(true);
        expect(proxy.isControlPlanePath('/qaap/api/cloud/push/subscribe-other')).to.equal(false);
    });

    it('does not forward the control-plane cookie to a tenant backend', () => {
        const proxy = createProxy() as unknown as {
            forwardHeaders(headers: Record<string, string>, target: typeof TARGET, assertion: string): Record<string, string | string[]>;
        };
        const headers = proxy.forwardHeaders({
            host: 'qaap.example.test',
            cookie: 'qaap-auth-session=control-plane-secret',
            connection: 'keep-alive',
            'x-request-id': 'request-1',
        }, TARGET, 'tenant-assertion');
        expect(headers.cookie).to.equal(undefined);
        expect(headers.connection).to.equal(undefined);
        expect(headers.host).to.equal('127.0.0.1:4873');
        expect(headers['x-request-id']).to.equal('request-1');
    });

    it('serves API-token management from the control plane and keeps the token out of tenants', () => {
        const proxy = createProxy() as unknown as {
            isControlPlanePath(url: string): boolean;
            forwardHeaders(headers: Record<string, string>, target: typeof TARGET, assertion: string): Record<string, string | string[]>;
        };
        expect(proxy.isControlPlanePath('/qaap/api/auth/api-tokens')).to.equal(true);
        const headers = proxy.forwardHeaders({ authorization: 'Bearer qaap_pat_secret' }, TARGET, 'tenant-assertion');
        expect(headers.authorization).to.equal(undefined);
        // Other Authorization schemes (a preview app's own auth) still pass through.
        expect(proxy.forwardHeaders({ authorization: 'Basic dXNlcjpwdw==' }, TARGET, 'a').authorization).to.equal('Basic dXNlcjpwdw==');
    });

    it('restores the required upgrade headers only for the tenant WebSocket hop', () => {
        const proxy = createProxy() as unknown as {
            forwardWebSocketHeaders(headers: Record<string, string>, target: typeof TARGET, assertion: string, tenantConnectionToken: string): Record<string, string | string[]>;
        };
        const headers = proxy.forwardWebSocketHeaders({
            host: 'qaap.example.test',
            connection: 'keep-alive, Upgrade',
            upgrade: 'websocket',
            cookie: 'qaap-auth-session=control-plane-secret',
            'sec-websocket-key': 'key',
        }, TARGET, 'tenant-assertion', 'tenant-private-token');
        expect(headers.connection).to.equal('Upgrade');
        expect(headers.upgrade).to.equal('websocket');
        expect(headers.cookie).to.equal('theia-connection-token=tenant-private-token');
        expect(headers.origin).to.equal('http://127.0.0.1:4873');
        expect(headers['sec-websocket-key']).to.equal('key');
    });

    describe('WebSocket upgrade to the tenant backend', () => {
        const SECRET = 'x'.repeat(40);
        const SESSION = { accessToken: 'gh-token', user: { provider: 'github' as const, login: 'alice', name: 'Alice' } };

        function createWebSocketProxy(port: number, invalidations: unknown[]): QaapTenantBackendProxyContribution & {
            proxyWebSocket(...args: unknown[]): Promise<void>;
            getTenantWebSocketConnectTimeoutMs(): number;
        } {
            const target = { ...TARGET, port };
            const proxy = createProxy() as unknown as Record<string, unknown>;
            proxy.auth = { userWorkspaceRoot: () => '/srv/qaap/users/alice' };
            proxy.activity = { beginOperation: () => () => undefined };
            proxy.docker = {
                ensureTenantBackend: async () => target,
                getTenantBackendConnectionToken: () => 'tenant-token',
                getTenantBackendAssertionSecret: () => SECRET,
                invalidateTenantBackendTarget: (login: string, cached: unknown) => invalidations.push([login, cached === target]),
            };
            proxy.getTenantWebSocketConnectTimeoutMs = () => 100;
            return proxy as unknown as QaapTenantBackendProxyContribution & {
                proxyWebSocket(...args: unknown[]): Promise<void>;
                getTenantWebSocketConnectTimeoutMs(): number;
            };
        }

        function upgradeRequest(): http.IncomingMessage {
            return { url: '/services', headers: { host: 'qaap.example.test', upgrade: 'websocket' } } as unknown as http.IncomingMessage;
        }

        function waitForClose(socket: PassThrough): Promise<void> {
            return new Promise(resolve => socket.once('close', () => resolve()));
        }

        it('evicts the cached target when the tenant backend refuses the connection', async () => {
            const probe = net.createServer();
            await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
            const port = (probe.address() as net.AddressInfo).port;
            await new Promise<void>(resolve => probe.close(() => resolve()));
            const invalidations: unknown[] = [];
            const proxy = createWebSocketProxy(port, invalidations);
            const socket = new PassThrough();
            const closed = waitForClose(socket);
            await proxy.proxyWebSocket(upgradeRequest(), socket, Buffer.alloc(0), 'alice', SESSION, [], {});
            await closed;
            expect(invalidations).to.deep.equal([['alice', true]]);
        });

        it('bounds a handshake a live tenant backend never answers without evicting the target', async () => {
            const sockets: net.Socket[] = [];
            const silent = net.createServer(connection => { sockets.push(connection); });
            await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
            try {
                const invalidations: unknown[] = [];
                const proxy = createWebSocketProxy((silent.address() as net.AddressInfo).port, invalidations);
                const socket = new PassThrough();
                const closed = waitForClose(socket);
                await proxy.proxyWebSocket(upgradeRequest(), socket, Buffer.alloc(0), 'alice', SESSION, [], {});
                await closed;
                // TCP connected, so the backend is alive (just slow): keep the cached target.
                expect(invalidations).to.deep.equal([]);
            } finally {
                sockets.forEach(connection => connection.destroy());
                await new Promise<void>(resolve => silent.close(() => resolve()));
            }
        });

        it('evicts the cached target when the tenant backend hangs up before answering the upgrade', async () => {
            const hangUp = net.createServer(connection => connection.destroy());
            await new Promise<void>(resolve => hangUp.listen(0, '127.0.0.1', resolve));
            try {
                const invalidations: unknown[] = [];
                const proxy = createWebSocketProxy((hangUp.address() as net.AddressInfo).port, invalidations);
                const socket = new PassThrough();
                const closed = waitForClose(socket);
                await proxy.proxyWebSocket(upgradeRequest(), socket, Buffer.alloc(0), 'alice', SESSION, [], {});
                await closed;
                expect(invalidations).to.deep.equal([['alice', true]]);
            } finally {
                await new Promise<void>(resolve => hangUp.close(() => resolve()));
            }
        });

        it('does not evict the target when the backend answers the upgrade with an HTTP response other than 403', async () => {
            const server = http.createServer((_req, res) => res.writeHead(404).end());
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            try {
                const invalidations: unknown[] = [];
                const proxy = createWebSocketProxy((server.address() as net.AddressInfo).port, invalidations);
                const socket = new PassThrough();
                const closed = waitForClose(socket);
                await proxy.proxyWebSocket(upgradeRequest(), socket, Buffer.alloc(0), 'alice', SESSION, [], {});
                await closed;
                expect(invalidations).to.deep.equal([]);
            } finally {
                server.closeAllConnections();
                await new Promise<void>(resolve => server.close(() => resolve()));
            }
        });

        it('evicts the cached target when the backend rejects the upgrade with 403 (rotated connection token)', async () => {
            const server = http.createServer((_req, res) => res.writeHead(403).end());
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            try {
                const invalidations: unknown[] = [];
                const proxy = createWebSocketProxy((server.address() as net.AddressInfo).port, invalidations);
                const socket = new PassThrough();
                const closed = waitForClose(socket);
                await proxy.proxyWebSocket(upgradeRequest(), socket, Buffer.alloc(0), 'alice', SESSION, [], {});
                await closed;
                expect(invalidations).to.deep.equal([['alice', true]]);
            } finally {
                server.closeAllConnections();
                await new Promise<void>(resolve => server.close(() => resolve()));
            }
        });
    });

    it('never shrinks the response wait below the floor once ensure used the budget', () => {
        const proxy = createProxy() as unknown as { remainingTenantProxyBudgetMs(deadline: number): number };
        expect(proxy.remainingTenantProxyBudgetMs(Date.now() - 1_000)).to.equal(5_000);
        expect(proxy.remainingTenantProxyBudgetMs(Date.now() + 60_000)).to.be.within(59_000, 60_000);
    });

    it('evicts only for unreachable backends, not for a slow live one', () => {
        const proxy = createProxy() as unknown as {
            shouldEvictTenantBackendTarget(error: unknown, timedOut: boolean, connected: boolean, responseStarted: boolean, clientAborted: boolean): boolean;
            isTenantBackendHangUp(error: unknown, responseStarted: boolean, clientAborted: boolean): boolean;
        };
        const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const timedOut = new Error('Tenant backend did not respond in time.');
        const hangUp = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        expect(proxy.shouldEvictTenantBackendTarget(refused, false, false, false, false)).to.equal(true);
        expect(proxy.shouldEvictTenantBackendTarget(timedOut, true, false, false, false)).to.equal(true);
        expect(proxy.shouldEvictTenantBackendTarget(timedOut, true, true, false, false)).to.equal(false);
        // A live backend that hangs up before answering is dead enough to evict...
        expect(proxy.shouldEvictTenantBackendTarget(hangUp, false, true, false, false)).to.equal(true);
        expect(proxy.shouldEvictTenantBackendTarget(new Error('socket hang up'), false, true, false, false)).to.equal(true);
        // ...but not once the response started, nor when the browser aborted.
        expect(proxy.shouldEvictTenantBackendTarget(hangUp, false, true, true, false)).to.equal(false);
        expect(proxy.shouldEvictTenantBackendTarget(hangUp, false, true, false, true)).to.equal(false);
    });

    it('classifies only a pre-response hang-up of a live client as a backend hang-up', () => {
        const proxy = createProxy() as unknown as {
            isTenantBackendHangUp(error: unknown, responseStarted: boolean, clientAborted: boolean): boolean;
        };
        const econnreset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        expect(proxy.isTenantBackendHangUp(new Error('socket hang up'), false, false)).to.equal(true);
        expect(proxy.isTenantBackendHangUp(econnreset, false, false)).to.equal(true);
        expect(proxy.isTenantBackendHangUp(epipe, false, false)).to.equal(true);
        expect(proxy.isTenantBackendHangUp(refused, false, false)).to.equal(false);
        expect(proxy.isTenantBackendHangUp(new Error('socket hang up'), true, false)).to.equal(false);
        expect(proxy.isTenantBackendHangUp(new Error('socket hang up'), false, true)).to.equal(false);
    });

    it('does not evict a live tenant backend when the HTTP response wait times out, and closes the upstream request', async () => {
        let tenantSawClose!: () => void;
        const tenantClosed = new Promise<void>(resolve => { tenantSawClose = resolve; });
        // Never answers; records when the proxy gives up so the tenant can cancel its work.
        const server = http.createServer((_req, tenantRes) => tenantRes.once('close', () => tenantSawClose()));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const invalidations: unknown[] = [];
            const proxy = createProxy() as unknown as Record<string, unknown> & {
                forwardHttp(req: unknown, res: unknown, target: unknown, assertion: string, tenantLogin: string, timeoutMs: number): void;
            };
            proxy.docker = { invalidateTenantBackendTarget: (...args: unknown[]) => invalidations.push(args) };
            const statuses: number[] = [];
            const done = new Promise<void>(resolve => {
                const res = {
                    headersSent: false,
                    writableFinished: false,
                    statusCode: 200,
                    once: () => undefined,
                    setHeader: () => undefined,
                    end: () => {
                        statuses.push(res.statusCode);
                        resolve();
                    },
                };
                const req = new PassThrough() as unknown as Record<string, unknown>;
                Object.assign(req, { method: 'GET', url: '/slow', headers: {} });
                proxy.forwardHttp(req, res, { ...TARGET, port: (server.address() as net.AddressInfo).port }, 'assertion', 'alice', 100);
                (req as unknown as PassThrough).end();
            });
            await done;
            await tenantClosed;
            expect(statuses).to.deep.equal([504]);
            expect(invalidations).to.deep.equal([]);
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it('closes the upstream request when the browser goes away before the response', async () => {
        let tenantSawClose!: () => void;
        const tenantClosed = new Promise<void>(resolve => { tenantSawClose = resolve; });
        let tenantGotRequest!: () => void;
        const tenantReceived = new Promise<void>(resolve => { tenantGotRequest = resolve; });
        const server = http.createServer((_req, tenantRes) => {
            tenantRes.once('close', () => tenantSawClose());
            tenantGotRequest();
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const proxy = createProxy() as unknown as Record<string, unknown> & {
                forwardHttp(req: unknown, res: unknown, target: unknown, assertion: string, tenantLogin: string, timeoutMs: number): void;
            };
            const invalidations: unknown[] = [];
            proxy.docker = { invalidateTenantBackendTarget: (...args: unknown[]) => invalidations.push(args) };
            let browserClose: (() => void) | undefined;
            const res = {
                headersSent: false,
                writableFinished: false,
                once: (event: string, listener: () => void) => {
                    if (event === 'close') {
                        browserClose = listener;
                    }
                },
                setHeader: () => undefined,
                end: () => undefined,
            };
            const req = new PassThrough() as unknown as Record<string, unknown>;
            Object.assign(req, { method: 'GET', url: '/slow', headers: {} });
            proxy.forwardHttp(req, res, { ...TARGET, port: (server.address() as net.AddressInfo).port }, 'assertion', 'alice', 60_000);
            (req as unknown as PassThrough).end();
            await tenantReceived;
            browserClose?.();
            await tenantClosed;
            expect(invalidations).to.deep.equal([]);
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    describe('upstream hang-up before the response (relay outliving its stopped backend)', () => {
        type ForwardingProxy = Record<string, unknown> & {
            forwardHttp(req: unknown, res: unknown, target: unknown, assertion: string, tenantLogin: string, timeoutMs: number,
                extraHeaders?: unknown, publicRoute?: unknown, retryOnConnectFailure?: () => Promise<void>): void;
        };

        const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

        function listenOn(server: net.Server | http.Server): Promise<number> {
            return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
        }

        function closeHttp(server: http.Server): Promise<void> {
            server.closeAllConnections();
            return new Promise(resolve => server.close(() => resolve()));
        }

        /** A front that forwards each request to `upstreamPort`; `replay` receives the proxy's one replay, if any. */
        function createForwardingFront(
            upstreamPort: number,
            invalidations: unknown[],
            replay?: { port: number; calls: number },
        ): http.Server {
            const proxy = createProxy() as unknown as ForwardingProxy;
            proxy.docker = { invalidateTenantBackendTarget: (...args: unknown[]) => invalidations.push(args) };
            return http.createServer((req, res) => {
                const retry = replay ? async (): Promise<void> => {
                    replay.calls += 1;
                    proxy.forwardHttp(req, res, { ...TARGET, port: replay.port }, 'assertion', 'alice', 5_000);
                } : undefined;
                proxy.forwardHttp(req, res, { ...TARGET, port: upstreamPort }, 'assertion', 'alice', 5_000, undefined, undefined, retry);
            });
        }

        function openGet(port: number, path = '/app'): Promise<{ status: number; req: http.ClientRequest }> {
            return new Promise((resolve, reject) => {
                const req = http.get({ host: '127.0.0.1', port, path }, res => {
                    res.resume();
                    resolve({ status: res.statusCode ?? 0, req });
                });
                req.on('error', reject);
            });
        }

        it('invalidates the target and replays a GET once when the backend hangs up before answering', async () => {
            const hangUp = net.createServer(connection => connection.destroy());
            const healthy = http.createServer((_req, res) => res.end('ok'));
            const hangUpPort = await listenOn(hangUp);
            const healthyPort = await listenOn(healthy);
            const invalidations: unknown[] = [];
            const replay = { port: healthyPort, calls: 0 };
            const front = createForwardingFront(hangUpPort, invalidations, replay);
            const frontPort = await listenOn(front);
            try {
                const { status, req } = await openGet(frontPort);
                req.destroy();
                expect(status).to.equal(200);
                expect(replay.calls).to.equal(1);
                expect(invalidations).to.deep.equal([['alice', { ...TARGET, port: hangUpPort }]]);
            } finally {
                hangUp.close();
                await closeHttp(healthy);
                await closeHttp(front);
            }
        });

        it('replays a hang-up only once: a second hang-up is a 502, with no third attempt', async () => {
            const hangUp = net.createServer(connection => connection.destroy());
            const alsoHangUp = net.createServer(connection => connection.destroy());
            const hangUpPort = await listenOn(hangUp);
            const alsoHangUpPort = await listenOn(alsoHangUp);
            const invalidations: unknown[] = [];
            const replay = { port: alsoHangUpPort, calls: 0 };
            const front = createForwardingFront(hangUpPort, invalidations, replay);
            const frontPort = await listenOn(front);
            try {
                const { status, req } = await openGet(frontPort).catch(() => ({ status: 502, req: undefined }));
                req?.destroy();
                expect(status).to.equal(502);
                expect(replay.calls).to.equal(1);
                // The replay's own target is evicted too; it is the same tenant, so the next request re-ensures it.
                expect(invalidations).to.have.length(2);
            } finally {
                hangUp.close();
                alsoHangUp.close();
                await closeHttp(front);
            }
        });

        it('does not invalidate when the backend already answered its headers and then cut the body', async () => {
            const cutting = http.createServer((req, res) => {
                res.writeHead(200);
                res.write('partial');
                setTimeout(() => req.socket.destroy(), 20);
            });
            const cuttingPort = await listenOn(cutting);
            const invalidations: unknown[] = [];
            const replay = { port: cuttingPort, calls: 0 };
            const front = createForwardingFront(cuttingPort, invalidations, replay);
            const frontPort = await listenOn(front);
            try {
                const { status, req } = await openGet(frontPort);
                req.destroy();
                await delay(100);
                expect(status).to.equal(200);
                expect(replay.calls).to.equal(0);
                expect(invalidations).to.deep.equal([]);
            } finally {
                await closeHttp(cutting);
                await closeHttp(front);
            }
        });

        it('does not invalidate or replay when the browser aborts while the backend has not answered', async () => {
            let tenantGotRequest!: () => void;
            const tenantReceived = new Promise<void>(resolve => { tenantGotRequest = resolve; });
            let tenantSawClose!: () => void;
            const tenantClosed = new Promise<void>(resolve => { tenantSawClose = resolve; });
            const silent = http.createServer((_req, tenantRes) => {
                tenantRes.once('close', () => tenantSawClose());
                tenantGotRequest();
            });
            const silentPort = await listenOn(silent);
            const invalidations: unknown[] = [];
            const replay = { port: silentPort, calls: 0 };
            const front = createForwardingFront(silentPort, invalidations, replay);
            const frontPort = await listenOn(front);
            try {
                // No response ever arrives, so the browser request is simply abandoned once the backend has it.
                const clientReq = http.get({ host: '127.0.0.1', port: frontPort, path: '/app' });
                clientReq.on('error', () => undefined);
                await tenantReceived;
                clientReq.destroy();
                await tenantClosed;
                await delay(100);
                expect(replay.calls).to.equal(0);
                expect(invalidations).to.deep.equal([]);
            } finally {
                await closeHttp(silent);
                await closeHttp(front);
            }
        });
    });

    describe('early request routing (before Express and Socket.IO)', () => {
        const SECRET = 'y'.repeat(40);
        const SESSION = { accessToken: 'gh-token', user: { provider: 'github' as const, login: 'alice', name: 'Alice' } };

        interface Seen { url?: string; headers: http.IncomingHttpHeaders }

        interface FrontOptions {
            authenticated: boolean;
            perTenant?: boolean;
            wsAllowed?: boolean;
            /** Files of the control plane's `lib/frontend`; enables the static split when set. */
            staticFiles?: string[];
            predictedBuild?: string;
            /** The billing store; without one nobody needs a plan. */
            billing?: object;
            /** Receives the target of the test's tenant server. */
            ensureTenantBackend?: (target: typeof TARGET) => Promise<unknown>;
            warmCalls?: unknown[][];
            /** Counts TCP connections the proxy opens to the tenant backend. */
            tenantConnections?: { count: number };
            /** Receives the arguments of every tenant target invalidation. */
            invalidations?: unknown[];
            /** Replaces the Express stand-in (default: answers `control-plane`). */
            original?: (proxy: Record<string, unknown>, req: http.IncomingMessage, res: http.ServerResponse) => void;
        }

        async function withTenantAndFront(
            tenantHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
            options: FrontOptions,
            run: (front: { port: number; originalHits: string[] }) => Promise<void>,
        ): Promise<void> {
            const tenant = http.createServer(tenantHandler);
            tenant.on('connection', () => {
                if (options.tenantConnections) {
                    options.tenantConnections.count += 1;
                }
            });
            await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
            const front = http.createServer();
            const originalHits: string[] = [];
            const proxy = createProxy() as unknown as Record<string, unknown> & { installRequestRouter(server: http.Server): void };
            // Stand-in for Express + engine.io, registered before the router like in production.
            front.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
                originalHits.push(req.url ?? '');
                if (options.original) {
                    options.original(proxy, req, res);
                    return;
                }
                res.end('control-plane');
            });
            if (options.staticFiles) {
                const manifest = new QaapFrontendStaticManifest() as unknown as { files: ReadonlySet<string> };
                manifest.files = new Set(options.staticFiles);
                proxy.staticManifest = manifest;
            }
            proxy.auth = {
                authenticate: () => options.authenticated
                    ? { kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: SESSION }
                    : { kind: 'unauthorized' },
                userWorkspaceRoot: () => '/srv/qaap/users/alice',
                logSecurityEvent: () => undefined,
            };
            proxy.activity = { touch: () => undefined, beginOperation: () => () => undefined };
            proxy.billing = options.billing;
            proxy.wsRequestValidator = { allowWsUpgrade: async () => options.wsAllowed ?? true };
            proxy.docker = {
                isBackendPerTenantEnabled: () => options.perTenant ?? true,
                ensureTenantBackend: async () => {
                    const target = { ...TARGET, port: (tenant.address() as net.AddressInfo).port };
                    return options.ensureTenantBackend ? options.ensureTenantBackend(target) : target;
                },
                getTenantBackendConnectionToken: () => 'tenant-token',
                getTenantBackendAssertionSecret: () => SECRET,
                invalidateTenantBackendTarget: (...args: unknown[]) => options.invalidations?.push(args),
                warmTenantBackend: (...args: unknown[]) => options.warmCalls?.push(args),
                predictTenantBackendBuild: async () => options.predictedBuild,
            };
            proxy.installRequestRouter(front);
            await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
            try {
                await run({ port: (front.address() as net.AddressInfo).port, originalHits });
            } finally {
                front.closeAllConnections();
                tenant.closeAllConnections();
                await new Promise<void>(resolve => front.close(() => resolve()));
                await new Promise<void>(resolve => tenant.close(() => resolve()));
            }
        }

        function request(
            port: number,
            path: string,
            headers: http.OutgoingHttpHeaders = {},
            method = 'GET',
        ): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
            return new Promise((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port, path, headers, method }, res => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', chunk => { body += chunk; });
                    res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
                });
                req.on('error', reject);
                req.end();
            });
        }

        it('shows the plans to an account without one, and never starts a backend for it', async () => {
            let ensured = 0;
            let access = false;
            const warmCalls: unknown[][] = [];
            await withTenantAndFront((_req, res) => res.end('tenant'), {
                authenticated: true, staticFiles: ['index.html', 'bundle.js'], warmCalls,
                ensureTenantBackend: async target => { ensured++; return target; },
                billing: { hasCloudAccess: async () => access, getOrCreateAccount: async () => ({ provider: 'whop' }), peekEntitlements: () => ({ planId: 'free' }) },
            }, async ({ port, originalHits }) => {
                const page = await request(port, '/?x=1', { accept: 'text/html,*/*' });
                expect(page.status).to.equal(402);
                expect(page.headers['cache-control']).to.equal('no-store');
                expect(page.body).to.contain('Your plan has ended').and.contain('data-plan="starter"').and.contain('data-plan="pro"').and.not.contain('data-plan="free"');
                const nonce = /<script nonce="([^"]+)">/.exec(page.body)![1];
                expect(page.headers['content-security-policy']).to.contain(`script-src 'nonce-${nonce}'`);
                for (const path of ['/bundle.js', '/socket.io/?EIO=4&transport=polling', '/qaap/api/agent-tasks', '/qaap-dev/3000/']) {
                    const answer = await request(port, path);
                    expect([path, answer.status, JSON.parse(answer.body).error]).to.deep.equal([path, 402, 'plan_required']);
                }
                expect((await request(port, '/', { accept: 'text/html' }, 'POST')).status).to.equal(402);
                expect([ensured, warmCalls, originalHits]).to.deep.equal([0, [], []]);
                // The way to the free desktop app, to sign out and to pay stay open.
                for (const path of ['/landing/index.html', '/qaap/desktop-downloads.json', '/qaap/api/auth/session', '/qaap/api/billing']) {
                    expect((await request(port, path)).body).to.equal('control-plane');
                }
                access = true;
                expect((await request(port, '/qaap/api/agent-tasks')).body).to.equal('tenant');
                expect(ensured).to.equal(1);
            });
        });

        it('sends Socket.IO polling of a signed-in tenant to its backend with the tenant token and origin', async () => {
            const seen: Seen[] = [];
            await withTenantAndFront((req, res) => {
                seen.push({ url: req.url, headers: req.headers });
                res.end('tenant');
            }, { authenticated: true }, async ({ port, originalHits }) => {
                const response = await request(port, '/socket.io/?EIO=4&transport=polling', {
                    cookie: 'qaap-auth-session=control-plane-secret; theia-connection-token=browser-token',
                    origin: 'https://qaap.example.test',
                });
                expect(response.body).to.equal('tenant');
                expect(originalHits).to.deep.equal([]);
            });
            expect(seen).to.have.length(1);
            expect(seen[0].url).to.equal('/socket.io/?EIO=4&transport=polling');
            expect(seen[0].headers.cookie).to.equal('theia-connection-token=tenant-token');
            expect(seen[0].headers.origin).to.match(/^http:\/\/127\.0\.0\.1:\d+$/);
            expect(seen[0].headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]).to.be.a('string');
        });

        it('invalidates the tenant target when Socket.IO polling is answered 403, and still forwards the 403', async () => {
            const invalidations: unknown[] = [];
            await withTenantAndFront((_req, res) => res.writeHead(403, { 'content-type': 'application/json' }).end('{"code":4,"message":"Forbidden"}'),
                { authenticated: true, invalidations }, async ({ port }) => {
                    const response = await request(port, '/socket.io/?EIO=4&transport=polling');
                    expect(response.status).to.equal(403);
                    expect(response.body).to.equal('{"code":4,"message":"Forbidden"}');
                });
            expect(invalidations).to.have.length(1);
            const [login, target] = invalidations[0] as [string, { tenantLogin: string }];
            expect(login).to.equal('alice');
            expect(target.tenantLogin).to.equal('alice');
        });

        it('does not invalidate the tenant target when Socket.IO polling is answered 200', async () => {
            const invalidations: unknown[] = [];
            await withTenantAndFront((_req, res) => res.end('tenant'), { authenticated: true, invalidations }, async ({ port }) => {
                expect((await request(port, '/socket.io/?EIO=4&transport=polling')).status).to.equal(200);
            });
            expect(invalidations).to.deep.equal([]);
        });

        it('does not invalidate the tenant target for a 403 from a non Socket.IO API path', async () => {
            const invalidations: unknown[] = [];
            await withTenantAndFront((_req, res) => res.writeHead(403).end('forbidden'), { authenticated: true, invalidations }, async ({ port }) => {
                expect((await request(port, '/qaap/api/x')).status).to.equal(403);
            });
            expect(invalidations).to.deep.equal([]);
        });

        it('rejects a polling handshake the outer WebSocket validators refuse', async () => {
            await withTenantAndFront((_req, res) => res.end('tenant'), { authenticated: true, wsAllowed: false }, async ({ port }) => {
                const response = await request(port, '/socket.io/?EIO=4&transport=polling');
                expect(response.status).to.equal(403);
            });
        });

        it('routes IDE and preview paths that earlier contributions would have served locally', async () => {
            await withTenantAndFront((req, res) => res.end(`tenant:${req.url}`), { authenticated: true }, async ({ port, originalHits }) => {
                expect((await request(port, '/qaap-dev/5173/')).body).to.equal('tenant:/qaap-dev/5173/');
                expect((await request(port, '/qaap-dev/api/current?projectId=p')).body).to.equal('tenant:/qaap-dev/api/current?projectId=p');
                expect((await request(port, '/files/?uri=x')).body).to.equal('tenant:/files/?uri=x');
                expect(originalHits).to.deep.equal([]);
            });
        });

        it('re-ensures a stale tenant target and retries a signed-in agent approval read', async () => {
            const seen: Seen[] = [];
            let ensureCalls = 0;
            // The stale target must refuse connections immediately on every OS. 127.0.0.2 is only
            // loopback on Linux; on macOS it is unrouted and the connect hangs past the test timeout.
            // A port that was just bound and released on 127.0.0.1 refuses instantly everywhere.
            const released = net.createServer();
            await new Promise<void>(resolve => released.listen(0, '127.0.0.1', resolve));
            const stalePort = (released.address() as net.AddressInfo).port;
            await new Promise<void>(resolve => released.close(() => resolve()));
            await withTenantAndFront((req, res) => {
                seen.push({ url: req.url, headers: req.headers });
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{"approvals":[]}');
            }, {
                authenticated: true,
                ensureTenantBackend: async target => {
                    ensureCalls++;
                    return ensureCalls === 1 ? { ...target, host: '127.0.0.1', port: stalePort } : target;
                },
            }, async ({ port, originalHits }) => {
                const response = await request(port, '/qaap/api/agent-approvals', {
                    cookie: `${QAAP_AUTH_SESSION_COOKIE}=valid-session`,
                });
                expect(response.status).to.equal(200);
                expect(response.body).to.equal('{"approvals":[]}');
                expect(originalHits).to.deep.equal([]);
            });

            expect(ensureCalls).to.equal(2);
            expect(seen).to.have.length(1);
            expect(seen[0].url).to.equal('/qaap/api/agent-approvals');
            expect(seen[0].headers.cookie).to.equal(undefined);
            expect(seen[0].headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]).to.be.a('string');
        });

        it('keeps control-plane paths, anonymous requests and the non-tenant mode on the original listeners', async () => {
            await withTenantAndFront((_req, res) => res.end('tenant'), { authenticated: true }, async ({ port, originalHits }) => {
                expect((await request(port, '/qaap/api/health')).body).to.equal('control-plane');
                expect(originalHits).to.deep.equal(['/qaap/api/health']);
            });
            await withTenantAndFront((_req, res) => res.end('tenant'), { authenticated: false }, async ({ port }) => {
                expect((await request(port, '/socket.io/?EIO=4&transport=polling')).body).to.equal('control-plane');
            });
            await withTenantAndFront((_req, res) => res.end('tenant'), { authenticated: true, perTenant: false }, async ({ port }) => {
                expect((await request(port, '/')).body).to.equal('control-plane');
            });
        });

        it('lets previewed apps keep their own cookies while Qaap cookies never cross', async () => {
            const seen: Seen[] = [];
            await withTenantAndFront((req, res) => {
                seen.push({ url: req.url, headers: req.headers });
                res.setHeader('Set-Cookie', ['app_session=1; Path=/', `${QAAP_AUTH_SESSION_COOKIE}=evil; Path=/`]);
                res.end('ok');
            }, { authenticated: true }, async ({ port }) => {
                const cookie = `${QAAP_AUTH_SESSION_COOKIE}=secret; app_session=abc; theia-connection-token=t`;
                const preview = await request(port, '/qaap-preview/u-alice-x/', { cookie });
                expect(preview.headers['set-cookie']).to.deep.equal(['app_session=1; Path=/']);
                const ide = await request(port, '/services/x', { cookie });
                expect(ide.headers['set-cookie']).to.equal(undefined);
            });
            expect(seen[0].headers.cookie).to.equal('app_session=abc');
            expect(seen[1].headers.cookie).to.equal(undefined);
        });

        it('refreshes the control-plane connection token cookie on proxied IDE responses when missing or stale and rejects invalid WS upgrades with 403', async () => {
            const tenant = http.createServer((_req, res) => {
                res.setHeader('Set-Cookie', ['theia-connection-token=tenant-only; Path=/']);
                res.end('ok');
            });
            await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
            const proxy = createProxy() as unknown as Record<string, unknown> & {
                installRequestRouter(server: http.Server): void;
                installUpgradeRouter(server: http.Server): void;
            };
            const front = http.createServer((_req, res) => res.end('control-plane'));
            proxy.auth = {
                authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: SESSION }),
                userWorkspaceRoot: () => '/srv/qaap/users/alice',
                logSecurityEvent: () => undefined,
            };
            proxy.activity = { touch: () => undefined, beginOperation: () => () => undefined };
            proxy.wsRequestValidator = { allowWsUpgrade: async () => false };
            proxy.browserConnectionToken = { value: 'cp-fresh-token' };
            proxy.docker = {
                isBackendPerTenantEnabled: () => true,
                ensureTenantBackend: async () => ({ ...TARGET, port: (tenant.address() as net.AddressInfo).port }),
                getTenantBackendConnectionToken: () => 'tenant-token',
                getTenantBackendAssertionSecret: () => SECRET,
                invalidateTenantBackendTarget: () => undefined,
                warmTenantBackend: () => undefined,
                predictTenantBackendBuild: async () => undefined,
            };
            proxy.installUpgradeRouter(front);
            proxy.installRequestRouter(front);
            await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
            const frontPort = (front.address() as net.AddressInfo).port;
            try {
                const stale = await request(frontPort, '/qaap/api/projects', { cookie: 'theia-connection-token=old-token' });
                expect(stale.headers['set-cookie']).to.deep.equal([
                    'theia-connection-token=cp-fresh-token; Path=/; HttpOnly; SameSite=Strict',
                ]);
                const fresh = await request(frontPort, '/qaap/api/projects', { cookie: 'theia-connection-token=cp-fresh-token' });
                expect(fresh.headers['set-cookie']).to.equal(undefined);
                const preview = await request(frontPort, '/qaap-preview/u-alice-x/', { cookie: 'theia-connection-token=old-token' });
                expect(preview.headers['set-cookie']).to.equal(undefined);

                const upgradeStatus = await new Promise<number>((resolve, reject) => {
                    const req = http.request({
                        host: '127.0.0.1',
                        port: frontPort,
                        path: '/qaap/api/agent-conversations/ws?v=2',
                        headers: {
                            Connection: 'Upgrade',
                            Upgrade: 'websocket',
                            'Sec-WebSocket-Version': '13',
                            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                        },
                    });
                    req.on('response', res => {
                        res.resume();
                        resolve(res.statusCode ?? 0);
                    });
                    req.on('error', reject);
                    req.end();
                });
                expect(upgradeStatus).to.equal(403);
            } finally {
                front.closeAllConnections();
                tenant.closeAllConnections();
                await new Promise<void>(resolve => front.close(() => resolve()));
                await new Promise<void>(resolve => tenant.close(() => resolve()));
            }
        });

        describe('static frontend from the control plane while the tenant backend warms', () => {
            const STATIC_ENV_KEYS = ['QAAP_BUILD_SHA', 'QAAP_BACKEND_PER_TENANT', 'QAAP_TENANT_STATIC_FROM_CONTROL_PLANE'] as const;
            let envSnapshot: Record<string, string | undefined>;
            const STATIC_FILES = [
                '/index.html', '/bundle.js', '/chunk-ABC.js', '/legal/terms.html', '/secondary-window.html',
                // Same-named files under tenant-owned prefixes must never be served by the control plane.
                '/hostedPlugin/p/x.js', '/webview/index.html', '/file/a.png', '/qaap-dev/3000/main.js', '/qaap-preview/id/app.js',
                '/services', '/qaap/api/x', '/x', '/a/b.js',
            ];
            const neverEnsured = (): Promise<unknown> => new Promise(() => undefined);

            beforeEach(() => {
                envSnapshot = {};
                for (const key of STATIC_ENV_KEYS) {
                    envSnapshot[key] = process.env[key];
                }
                process.env.QAAP_BUILD_SHA = 'abc1234';
                process.env.QAAP_BACKEND_PER_TENANT = '1';
                delete process.env.QAAP_TENANT_STATIC_FROM_CONTROL_PLANE;
            });

            afterEach(() => {
                for (const key of STATIC_ENV_KEYS) {
                    if (envSnapshot[key] === undefined) {
                        delete process.env[key];
                    } else {
                        process.env[key] = envSnapshot[key];
                    }
                }
            });

            it('serves the static frontend from the control plane even when the tenant backend never becomes ready', async () => {
                const warmCalls: unknown[][] = [];
                await withTenantAndFront((_req, res) => res.end('tenant'), {
                    authenticated: true, staticFiles: STATIC_FILES, predictedBuild: 'abc1234', ensureTenantBackend: neverEnsured, warmCalls,
                }, async ({ port, originalHits }) => {
                    for (const path of ['/', '/index.html', '/bundle.js?qaap-build=x', '/chunk-ABC.js', '/legal/terms.html']) {
                        const response = await request(port, path);
                        expect(response.body, path).to.equal('control-plane');
                        expect(response.headers['x-qaap-static-origin'], path).to.equal('control-plane');
                    }
                    expect(originalHits).to.deep.equal(['/', '/index.html', '/bundle.js?qaap-build=x', '/chunk-ABC.js', '/legal/terms.html']);
                });
                expect(warmCalls).to.have.length(5);
                expect(warmCalls[0]).to.deep.equal(['alice', '/srv/qaap/users/alice']);
            });

            for (const [label, setup] of [
                ['the tenant runs another build', { predictedBuild: 'old5678' }],
                ['the tenant build is unknown (e.g. deferred recreation)', { predictedBuild: undefined }],
                ['both run an unversioned dev build', { predictedBuild: 'dev', ownBuild: 'dev' }],
                ['the kill switch is off', { predictedBuild: 'abc1234', killSwitch: true }],
            ] as const) {
                it(`proxies the static frontend to the tenant when ${label}`, async () => {
                    const options = setup as { predictedBuild?: string; ownBuild?: string; killSwitch?: boolean };
                    if (options.ownBuild) {
                        process.env.QAAP_BUILD_SHA = options.ownBuild;
                    }
                    if (options.killSwitch) {
                        process.env.QAAP_TENANT_STATIC_FROM_CONTROL_PLANE = '0';
                    }
                    const warmCalls: unknown[][] = [];
                    await withTenantAndFront((req, res) => res.end(`tenant:${req.url}`), {
                        authenticated: true, staticFiles: STATIC_FILES, predictedBuild: options.predictedBuild, warmCalls,
                    }, async ({ port, originalHits }) => {
                        const response = await request(port, '/index.html');
                        expect(response.body).to.equal('tenant:/index.html');
                        expect(response.headers['x-qaap-static-origin']).to.equal(options.killSwitch ? undefined : 'tenant');
                        expect((await request(port, '/chunk-ABC.js')).body).to.equal('tenant:/chunk-ABC.js');
                        expect(originalHits).to.deep.equal([]);
                    });
                    expect(warmCalls).to.have.length(options.killSwitch ? 0 : 2);
                });
            }

            it('always proxies tenant-owned, unsafe and non-GET requests', async () => {
                await withTenantAndFront((req, res) => res.end(`tenant:${req.method}:${req.url}`), {
                    authenticated: true, staticFiles: STATIC_FILES, predictedBuild: 'abc1234',
                }, async ({ port, originalHits }) => {
                    for (const path of [
                        '/hostedPlugin/p/x.js', '/webview/index.html', '/file/a.png', '/qaap-dev/3000/main.js', '/qaap-preview/id/app.js',
                        '/socket.io/?EIO=4', '/services', '/qaap/api/x', '/%2e%2e/x', '/a%2Fb.js', '/not-a-frontend-file.js',
                    ]) {
                        expect((await request(port, path)).body, path).to.equal(`tenant:GET:${path}`);
                    }
                    expect((await request(port, '/index.html', {}, 'POST')).body).to.equal('tenant:POST:/index.html');
                    expect(originalHits).to.deep.equal([]);
                });
            });

            it('lets a request handed back to the control plane through the Express middleware, also after the .gz rewrite', async () => {
                await withTenantAndFront((_req, res) => res.end('tenant'), {
                    authenticated: true, staticFiles: STATIC_FILES, predictedBuild: 'abc1234', ensureTenantBackend: neverEnsured,
                    original: (proxy, req, res) => {
                        let middleware: ((req: unknown, res: unknown, next: () => void) => void) | undefined;
                        (proxy as unknown as { configure(app: unknown): void }).configure({ use: (handler: typeof middleware) => { middleware = handler; } });
                        // What `serveGzipped` does before contribution middleware runs. `/bundle.js.gz` is not in the
                        // manifest above, so only the request mark (not a re-classification) lets it through.
                        req.url = `${(req.url ?? '/').split('?', 1)[0]}.gz`;
                        middleware!(req, res, () => res.end(`served:${req.url}`));
                    },
                }, async ({ port }) => {
                    expect((await request(port, '/bundle.js?v=1')).body).to.equal('served:/bundle.js.gz');
                });
            });

            it('applies the same split in the middleware-only fallback, classifying the original URL', async () => {
                const proxy = createProxy() as unknown as Record<string, unknown> & {
                    proxyAuthenticatedRequest(req: unknown, res: unknown, next: () => void): Promise<void>;
                };
                const warmCalls: unknown[][] = [];
                const manifest = new QaapFrontendStaticManifest() as unknown as { files: ReadonlySet<string> };
                manifest.files = new Set(STATIC_FILES);
                proxy.staticManifest = manifest;
                proxy.auth = {
                    authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: SESSION }),
                    userWorkspaceRoot: () => '/srv/qaap/users/alice',
                };
                proxy.activity = { touch: () => undefined };
                proxy.docker = {
                    warmTenantBackend: (...args: unknown[]) => warmCalls.push(args),
                    predictTenantBackendBuild: async () => 'abc1234',
                    ensureTenantBackend: neverEnsured,
                };
                const headers: Record<string, unknown> = {};
                const res = { headersSent: false, setHeader: (key: string, value: unknown) => { headers[key] = value; } };
                let nextCalled = false;
                await proxy.proxyAuthenticatedRequest(
                    { method: 'GET', url: '/bundle.js.gz', originalUrl: '/bundle.js', headers: {} }, res, () => { nextCalled = true; });
                expect(nextCalled).to.equal(true);
                expect(headers['X-Qaap-Static-Origin']).to.equal('control-plane');
                expect(warmCalls).to.have.length(1);
            });

            it('drops the encoding headers a compression rewrite set before proxying to the tenant in the fallback', async () => {
                const proxy = createProxy() as unknown as Record<string, unknown> & {
                    proxyAuthenticatedRequest(req: unknown, res: unknown, next: () => void): Promise<void>;
                };
                proxy.auth = {
                    authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: SESSION }),
                    userWorkspaceRoot: () => '/srv/qaap/users/alice',
                };
                proxy.activity = { touch: () => undefined };
                proxy.docker = { ensureTenantBackend: async () => ({ host: '127.0.0.1', port: 1 }) };
                proxy.createTenantAssertion = () => 'assertion';
                let forwardedWith: Record<string, unknown> | undefined;
                proxy.forwardHttp = (_req: unknown, res: { headers: Record<string, unknown> }) => { forwardedWith = { ...res.headers }; };
                const headers: Record<string, unknown> = { 'Content-Encoding': 'br', 'Content-Type': 'text/javascript', 'Vary': 'Accept-Encoding' };
                const res = {
                    headers, headersSent: false,
                    setHeader: (key: string, value: unknown) => { headers[key] = value; },
                    removeHeader: (key: string) => { delete headers[key]; },
                };
                await proxy.proxyAuthenticatedRequest(
                    { method: 'GET', url: '/qaap/api/x.js.br', originalUrl: '/qaap/api/x.js', headers: {} }, res, () => undefined);
                expect(forwardedWith).to.deep.equal({ 'Vary': 'Accept-Encoding' });
            });

            it('does not let a Content-Encoding: br set before the late proxy route reach a real http response', async () => {
                const tenant = http.createServer((_req, res) => {
                    res.setHeader('Content-Type', 'text/javascript');
                    res.end('tenant body');
                });
                await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
                const proxy = createProxy() as unknown as Record<string, unknown> & {
                    proxyAuthenticatedRequest(req: http.IncomingMessage, res: http.ServerResponse, next: () => void): Promise<void>;
                };
                proxy.auth = {
                    authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: { accessToken: 't', user: { provider: 'github', login: 'alice', name: 'Alice' } } }),
                    userWorkspaceRoot: () => '/srv/qaap/users/alice',
                    logSecurityEvent: () => undefined,
                };
                proxy.activity = { touch: () => undefined, beginOperation: () => () => undefined };
                proxy.docker = {
                    ensureTenantBackend: async () => ({ ...TARGET, port: (tenant.address() as net.AddressInfo).port }),
                    getTenantBackendConnectionToken: () => 'tenant-token',
                    getTenantBackendAssertionSecret: () => 'z'.repeat(40),
                    invalidateTenantBackendTarget: () => undefined,
                };
                const late = http.createServer((req, res) => {
                    // What QaapBrotliStaticContribution does before this middleware runs.
                    res.setHeader('Content-Encoding', 'br');
                    res.setHeader('Content-Type', 'text/javascript');
                    res.setHeader('Vary', 'Accept-Encoding');
                    void proxy.proxyAuthenticatedRequest(req, res, () => res.end('next'));
                });
                await new Promise<void>(resolve => late.listen(0, '127.0.0.1', resolve));
                try {
                    const response = await new Promise<{ body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
                        const req = http.request({
                            host: '127.0.0.1', port: (late.address() as net.AddressInfo).port, path: '/qaap/api/x.js', headers: { 'Accept-Encoding': 'br' },
                        }, res => {
                            let body = '';
                            res.setEncoding('utf8');
                            res.on('data', chunk => { body += chunk; });
                            res.on('end', () => resolve({ body, headers: res.headers }));
                        });
                        req.on('error', reject);
                        req.end();
                    });
                    expect(response.body).to.equal('tenant body');
                    expect(response.headers['content-encoding']).to.equal(undefined);
                } finally {
                    late.closeAllConnections();
                    tenant.closeAllConnections();
                    await new Promise<void>(resolve => late.close(() => resolve()));
                    await new Promise<void>(resolve => tenant.close(() => resolve()));
                }
            });

            it('opens no upstream request for a polling request abandoned during the cold start', async () => {
                const tenantHits: string[] = [];
                const tenantConnections = { count: 0 };
                let finishEnsure!: () => void;
                let ensureStarted!: () => void;
                const started = new Promise<void>(resolve => { ensureStarted = resolve; });
                await withTenantAndFront((req, res) => {
                    tenantHits.push(req.url ?? '');
                    res.end('tenant');
                }, {
                    authenticated: true,
                    staticFiles: STATIC_FILES,
                    predictedBuild: 'abc1234',
                    tenantConnections,
                    ensureTenantBackend: target => {
                        ensureStarted();
                        return new Promise(resolve => { finishEnsure = () => resolve(target); });
                    },
                }, async ({ port }) => {
                    const browser = http.request({ host: '127.0.0.1', port, path: '/socket.io/?EIO=4&transport=polling' });
                    browser.on('error', () => undefined);
                    browser.end();
                    await started;
                    browser.destroy();
                    await new Promise(resolve => setTimeout(resolve, 50));
                    finishEnsure();
                    await new Promise(resolve => setTimeout(resolve, 50));
                });
                expect(tenantHits).to.deep.equal([]);
                expect(tenantConnections.count).to.equal(0);
            });
        });

        it('raises http.Server keepAliveTimeout above Caddy keepalive and headersTimeout above keepAliveTimeout', () => {
            const proxy = createProxy() as unknown as { configureServerKeepAlive(server: http.Server): void };
            const server = http.createServer();
            expect(server.keepAliveTimeout).to.equal(5_000);
            proxy.configureServerKeepAlive(server);
            expect(server.keepAliveTimeout).to.be.at.least(65_000);
            expect(server.headersTimeout).to.be.greaterThan(server.keepAliveTimeout);
        });

        it('does not log a spurious proxy error when the browser aborts an in-flight proxied request', async () => {
            let releaseTenant!: () => void;
            let tenantReached!: () => void;
            const reached = new Promise<void>(resolve => { tenantReached = resolve; });
            const tenant = http.createServer((_req, res) => {
                tenantReached();
                new Promise<void>(resolve => { releaseTenant = resolve; }).then(() => {
                    if (!res.destroyed) {
                        res.end('late');
                    }
                });
            });
            await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
            const proxy = createProxy() as unknown as Record<string, unknown> & {
                forwardHttp(req: http.IncomingMessage, res: http.ServerResponse, target: typeof TARGET, assertion: string, tenantLogin: string): void;
            };
            proxy.docker = { invalidateTenantBackendTarget: () => undefined };
            proxy.previewRoutes = { record: () => undefined };
            const front = http.createServer((req, res) => {
                proxy.forwardHttp(req, res, { ...TARGET, port: (tenant.address() as net.AddressInfo).port }, 'assertion', 'alice');
            });
            await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
            const warnings: string[] = [];
            const originalWarn = console.warn;
            console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
            try {
                const clientReq = http.request({ host: '127.0.0.1', port: (front.address() as net.AddressInfo).port, path: '/qaap/api/test' });
                clientReq.on('error', () => undefined);
                clientReq.end();
                await reached;
                clientReq.destroy();
                await new Promise(resolve => setTimeout(resolve, 60));
                expect(warnings.filter(line => line.includes('[qaap-tenant-proxy]'))).to.deep.equal([]);
            } finally {
                console.warn = originalWarn;
                releaseTenant?.();
                front.closeAllConnections();
                tenant.closeAllConnections();
                await new Promise<void>(resolve => front.close(() => resolve()));
                await new Promise<void>(resolve => tenant.close(() => resolve()));
            }
        });

        it('can be switched off for middleware-only routing', () => {
            const previous = process.env.QAAP_TENANT_PROXY_EARLY_ROUTING;
            try {
                process.env.QAAP_TENANT_PROXY_EARLY_ROUTING = '0';
                const proxy = createProxy() as unknown as { installRequestRouter(server: http.Server): void };
                const server = http.createServer();
                const listener = (): void => undefined;
                server.on('request', listener);
                proxy.installRequestRouter(server);
                expect(server.listeners('request')).to.deep.equal([listener]);
            } finally {
                if (previous === undefined) {
                    delete process.env.QAAP_TENANT_PROXY_EARLY_ROUTING;
                } else {
                    process.env.QAAP_TENANT_PROXY_EARLY_ROUTING = previous;
                }
            }
        });
    });
});
