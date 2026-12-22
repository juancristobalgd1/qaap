// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import * as net from 'net';
import { QAAP_TENANT_BACKEND_ASSERTION_HEADER } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_AUTH_SESSION_COOKIE } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QAAP_PREVIEW_ACCESS_COOKIE_NAME } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-forward-headers';
import { QAAP_PREVIEW_ROUTE_HEADER } from '@theia/qaap-shared-core/lib/common/qaap-preview-route';
import { buildQaapPreviewId } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import type { QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import { QaapTenantBackendProxyContribution } from './qaap-tenant-backend-proxy';
import { QaapTenantPreviewRouteTable } from './qaap-tenant-preview-route-table';

class MemoryRouteTable extends QaapTenantPreviewRouteTable {
    protected readonly persisted = new Map<string, unknown>();

    protected override getSqliteStore(): QaapSqliteStore {
        return {
            get: (key: string) => this.persisted.get(key),
            set: (key: string, value: unknown) => { this.persisted.set(key, value); },
            delete: (key: string) => this.persisted.delete(key),
        } as unknown as QaapSqliteStore;
    }
}

interface Seen { tenant: string; url?: string; headers: http.IncomingHttpHeaders }

const SHARE = 'AbCdEfGh_123-xy';
const BASE_DOMAIN = 'preview.example.test';
const ALICE_PREVIEW = buildQaapPreviewId({
    userId: 'alice', workspaceId: 'file:///w', projectId: 'file:///w', conversationId: 'c', processId: '1b2c3d4e-0000-0000-0000-000000000000',
});

describe('QaapTenantBackendProxyContribution public preview routing', () => {
    let backends: Map<string, http.Server>;
    let seen: Seen[];
    let front: http.Server;
    let frontPort: number;
    let originalHits: string[];
    let routes: MemoryRouteTable;
    let signedIn: string | undefined;
    const savedEnv: Record<string, string | undefined> = {};

    function setEnv(key: string, value: string | undefined): void {
        if (!(key in savedEnv)) {
            savedEnv[key] = process.env[key];
        }
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    async function startBackend(tenant: string, handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<void> {
        const server = http.createServer((req, res) => {
            seen.push({ tenant, url: req.url, headers: req.headers });
            if (handler) {
                handler(req, res);
                return;
            }
            res.end(`${tenant}:${req.url}`);
        });
        server.on('upgrade', (req, socket: net.Socket) => {
            seen.push({ tenant, url: req.url, headers: req.headers });
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
            socket.on('error', () => socket.destroy());
            socket.on('data', chunk => socket.end(`${tenant}:${chunk}`));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        backends.set(tenant, server);
    }

    let gate: QaapBackgroundWorkGate;

    beforeEach(async () => {
        backends = new Map();
        seen = [];
        originalHits = [];
        signedIn = undefined;
        routes = new MemoryRouteTable();
        setEnv('QAAP_OAUTH_PUBLIC_URL', 'https://qaap.example.test');
        setEnv('QAAP_PREVIEW_BASE_DOMAIN', BASE_DOMAIN);
        setEnv('QAAP_TENANT_PREVIEW_ROUTING', undefined);
        await startBackend('alice');
        await startBackend('mallory');
        front = http.createServer();
        front.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
            originalHits.push(req.url ?? '');
            res.end('control-plane');
        });
        front.on('upgrade', (_req, socket: net.Socket) => {
            originalHits.push('upgrade');
            socket.destroy();
        });
        const proxy = new QaapTenantBackendProxyContribution() as unknown as Record<string, unknown> & {
            installRequestRouter(server: http.Server): void;
            installUpgradeRouter(server: http.Server): void;
        };
        gate = new QaapBackgroundWorkGate();
        proxy.workGate = gate;
        proxy.previewRoutes = routes;
        proxy.auth = {
            authenticate: () => signedIn
                ? { kind: 'authenticated', userLogin: signedIn, sessionId: 's', session: { accessToken: 't', user: { provider: 'github', login: signedIn, name: signedIn } } }
                : { kind: 'unauthorized' },
            userWorkspaceRoot: () => '/srv/root',
            logSecurityEvent: () => undefined,
        };
        proxy.activity = { touch: () => undefined, beginOperation: () => () => undefined };
        proxy.wsRequestValidator = { allowWsUpgrade: async () => true };
        proxy.docker = {
            isBackendPerTenantEnabled: () => true,
            tenantRootForLogin: (login: string) => `/srv/${login}`,
            ensureTenantBackend: async (login: string) => {
                const server = backends.get(login.toLowerCase());
                return { containerId: login, containerName: login, host: '127.0.0.1', port: (server!.address() as net.AddressInfo).port, tenantLogin: login };
            },
            getTenantBackendConnectionToken: () => 'tenant-token',
            getTenantBackendAssertionSecret: () => 'z'.repeat(40),
            invalidateTenantBackendTarget: () => undefined,
        };
        proxy.installRequestRouter(front);
        proxy.installUpgradeRouter(front);
        await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
        frontPort = (front.address() as net.AddressInfo).port;
    });

    afterEach(async () => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
            delete savedEnv[key];
        }
        front.closeAllConnections();
        await new Promise<void>(resolve => front.close(() => resolve()));
        for (const server of backends.values()) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    function request(path: string, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: frontPort, path, headers }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
            });
            req.on('error', reject);
            req.end();
        });
    }

    it('learns routes only from the tenant backend answering that tenant, and strips the header', async () => {
        backends.get('alice')!.removeAllListeners('request');
        backends.get('alice')!.on('request', (_req, res: http.ServerResponse) => {
            res.setHeader(QAAP_PREVIEW_ROUTE_HEADER, `share:${SHARE}, preview:${ALICE_PREVIEW}`);
            res.end('{}');
        });
        signedIn = 'alice';
        const created = await request('/qaap/api/cloud/preview-shares');
        expect(created.headers[QAAP_PREVIEW_ROUTE_HEADER]).to.equal(undefined);
        expect(routes.resolve('share', SHARE)).to.equal('alice');
        expect(routes.resolve('preview', ALICE_PREVIEW)).to.equal('alice');
    });

    it('never lets a backend register a preview id that names another tenant', async () => {
        backends.get('mallory')!.removeAllListeners('request');
        backends.get('mallory')!.on('request', (_req, res: http.ServerResponse) => {
            res.setHeader(QAAP_PREVIEW_ROUTE_HEADER, `preview:${ALICE_PREVIEW}`);
            res.end('{}');
        });
        signedIn = 'mallory';
        await request('/qaap-dev/api/current');
        expect(routes.resolve('preview', ALICE_PREVIEW)).to.equal(undefined);
    });

    it('serves a share link from its owner backend for anonymous and other signed-in visitors, without their identity', async () => {
        routes.record({ kind: 'share', id: SHARE }, 'alice');
        const anonymous = await request(`/qaap-dev/public/${SHARE}/app.js?x=1`, {
            cookie: `${QAAP_AUTH_SESSION_COOKIE}=secret; app=1; ${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=cap`,
            [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'forged',
        });
        expect(anonymous.body).to.equal(`alice:/qaap-dev/public/${SHARE}/app.js?x=1`);
        signedIn = 'mallory';
        const otherUser = await request(`/qaap-dev/public/${SHARE}/`);
        expect(otherUser.body).to.equal(`alice:/qaap-dev/public/${SHARE}/`);
        expect(seen.map(entry => entry.tenant)).to.deep.equal(['alice', 'alice']);
        for (const entry of seen) {
            expect(entry.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]).to.equal(undefined);
        }
        expect(seen[0].headers.cookie).to.equal(undefined);
        expect(originalHits).to.deep.equal([]);
    });

    it('inserts the storage shim into a share document served by the owner backend', async () => {
        routes.record({ kind: 'share', id: SHARE }, 'alice');
        backends.get('alice')!.removeAllListeners('request');
        backends.get('alice')!.on('request', (req, res: http.ServerResponse) => {
            seen.push({ tenant: 'alice', url: req.url, headers: req.headers });
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<!doctype html><html><head></head><body>app</body></html>');
        });
        const page = await request(`/qaap-dev/public/${SHARE}/`, { accept: 'text/html', 'accept-encoding': 'gzip' });
        expect(page.body).to.include('<head><script data-qaap-share-shim>');
        expect(seen[seen.length - 1].headers['accept-encoding']).to.equal(undefined);
    });

    it('gives a share no Set-Cookie, adds the sandbox policy and refuses a service worker on the owner path', async () => {
        routes.record({ kind: 'share', id: SHARE }, 'alice');
        backends.get('alice')!.removeAllListeners('request');
        backends.get('alice')!.on('request', (_req, res: http.ServerResponse) => {
            res.setHeader('Set-Cookie', 'planted=1; Path=/');
            res.end('ok');
        });
        const page = await request(`/qaap-dev/public/${SHARE}/`);
        expect(page.headers['set-cookie']).to.equal(undefined);
        expect(String(page.headers['content-security-policy'])).to.include('sandbox');
        expect(page.headers['access-control-allow-origin']).to.equal('*');
        const worker = await request(`/qaap-dev/public/${SHARE}/sw.js`, { 'service-worker': 'script' });
        expect(worker.status).to.equal(403);
        expect(seen.filter(entry => entry.url?.endsWith('/sw.js'))).to.deep.equal([]);
    });

    describe('while the backend is draining', () => {
        it('marks a public-preview response Connection: close, and leaves normal operation alone', async () => {
            routes.record({ kind: 'share', id: SHARE }, 'alice');
            const normal = await request(`/qaap-dev/public/${SHARE}/`);
            expect(normal.headers.connection).to.equal('keep-alive');
            gate.setDeployDraining(true);
            const draining = await request(`/qaap-dev/public/${SHARE}/`);
            expect(draining.body).to.equal(`alice:/qaap-dev/public/${SHARE}/`);
            expect(draining.headers.connection).to.equal('close');
        });

        it('marks a tenant-routed authenticated response Connection: close, even if the tenant answers keep-alive', async () => {
            signedIn = 'alice';
            backends.get('alice')!.removeAllListeners('request');
            backends.get('alice')!.on('request', (_req, res: http.ServerResponse) => {
                res.setHeader('Connection', 'keep-alive');
                res.end('tenant');
            });
            expect((await request('/qaap-dev/api/current')).headers.connection).to.equal('keep-alive');
            gate.setDeployDraining(true);
            const draining = await request('/qaap-dev/api/current');
            expect(draining.body).to.equal('tenant');
            expect(draining.headers.connection).to.equal('close');
            expect(originalHits).to.deep.equal([]);
        });

        it('marks control-plane responses too, and leaves WebSocket upgrades alone', async () => {
            gate.setDeployDraining(true);
            expect((await request('/anything')).headers.connection).to.equal('close');
            routes.record({ kind: 'preview', id: ALICE_PREVIEW }, 'alice');
            expect(await upgrade('/hmr', `${ALICE_PREVIEW}.${BASE_DOMAIN}`)).to.deep.equal({ status: 101, upgraded: true });
        });
    });

    it('leaves unknown share tokens to the control plane (legacy shares / 404)', async () => {
        const response = await request(`/qaap-dev/public/${SHARE}/`);
        expect(response.body).to.equal('control-plane');
        expect(seen).to.deep.equal([]);
    });

    it('routes an isolated preview host to its owner with the capability cookie and public host', async () => {
        routes.record({ kind: 'preview', id: ALICE_PREVIEW }, 'alice');
        backends.get('alice')!.removeAllListeners('request');
        backends.get('alice')!.on('request', (req, res: http.ServerResponse) => {
            seen.push({ tenant: 'alice', url: req.url, headers: req.headers });
            res.setHeader('Set-Cookie', [
                `${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=cap; Path=/; HttpOnly`,
                `${QAAP_AUTH_SESSION_COOKIE}=evil; Path=/`,
                'theia-connection-token=t; Path=/; Domain=tenant.internal; SameSite=Strict; Expires=Wed, 21 Oct 2030 07:28:00 GMT',
                'app=2; Path=/',
            ]);
            res.end('preview');
        });
        signedIn = 'mallory';
        const host = `${ALICE_PREVIEW}.${BASE_DOMAIN}`;
        const response = await request('/index.html', {
            host,
            'x-forwarded-proto': 'https',
            cookie: `${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=cap; ${QAAP_AUTH_SESSION_COOKIE}=secret; app=1`,
        });
        expect(response.body).to.equal('preview');
        // The session cookie never passes; the isolated host's own `theia-connection-token` is the previewed
        // app's (a previewed Theia/Qaap app needs it for its Socket.IO), so it passes on a preview host.
        expect(response.headers['set-cookie']).to.deep.equal([
            `${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=cap; Path=/; HttpOnly`,
            'theia-connection-token=t; Path=/; Expires=Wed, 21 Oct 2030 07:28:00 GMT; HttpOnly; Secure; SameSite=None; Partitioned',
            'app=2; Path=/',
        ]);
        expect(seen[0].headers['x-forwarded-host']).to.equal(host);
        expect(seen[0].headers.cookie).to.equal(`${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=cap; app=1`);
        expect(seen[0].headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]).to.equal(undefined);
    });

    it('carries preview-host WebSockets (HMR) to the owner backend', async () => {
        routes.record({ kind: 'preview', id: ALICE_PREVIEW }, 'alice');
        const reply = await new Promise<string>((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1', port: frontPort, path: '/hmr',
                headers: { host: `${ALICE_PREVIEW}.${BASE_DOMAIN}`, connection: 'Upgrade', upgrade: 'websocket' },
            });
            req.on('upgrade', (_res, socket) => {
                socket.once('data', (chunk: Buffer) => {
                    resolve(chunk.toString());
                    socket.destroy();
                });
                socket.write('ping');
            });
            req.on('error', reject);
            req.end();
        });
        expect(reply).to.equal('alice:ping');
    });

    function upgrade(path: string, host?: string): Promise<{ status?: number; upgraded: boolean }> {
        return new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1', port: frontPort, path,
                headers: { ...(host ? { host } : {}), connection: 'Upgrade', upgrade: 'websocket' },
            });
            req.on('upgrade', (_res, socket) => {
                // Round-trip once so both hops are torn down by the backend's `end`.
                socket.once('data', () => {
                    socket.destroy();
                    resolve({ status: 101, upgraded: true });
                });
                socket.write('ping');
            });
            req.on('response', res => {
                res.resume();
                resolve({ status: res.statusCode, upgraded: false });
            });
            req.on('error', error => (error as NodeJS.ErrnoException).code === 'ECONNRESET'
                ? resolve({ upgraded: false })
                : reject(error));
            req.end();
        });
    }

    it('completes the WebSocket handshake of a share and relays its data', async () => {
        routes.record({ kind: 'share', id: SHARE }, 'alice');
        const reply = await upgrade(`/qaap-dev/public/${SHARE}/hmr`);
        expect(reply).to.deep.equal({ status: 101, upgraded: true });
        expect(seen.map(entry => entry.tenant)).to.deep.equal(['alice']);
    });

    it('refuses an anonymous Theia Socket.IO upgrade instead of handing it to the control plane', async () => {
        const reply = await upgrade('/socket.io/?EIO=4&transport=websocket');
        expect(reply).to.deep.equal({ status: 401, upgraded: false });
        expect(originalHits).to.deep.equal([]);
    });

    it('still gives anonymous non-Socket.IO upgrades to the listeners that authenticate them', async () => {
        await upgrade('/qaap/api/agent/conversations/ws');
        expect(originalHits).to.deep.equal(['upgrade']);
    });

    it('keeps the Socket.IO path of a public preview routed to its owner', async () => {
        routes.record({ kind: 'preview', id: ALICE_PREVIEW }, 'alice');
        const reply = await upgrade('/socket.io/?EIO=4&transport=websocket', `${ALICE_PREVIEW}.${BASE_DOMAIN}`);
        expect(reply.upgraded).to.equal(true);
        expect(seen.map(entry => entry.tenant)).to.deep.equal(['alice']);
        expect(originalHits).to.deep.equal([]);
    });

    it('is disabled by QAAP_TENANT_PREVIEW_ROUTING=0', async () => {
        routes.record({ kind: 'share', id: SHARE }, 'alice');
        setEnv('QAAP_TENANT_PREVIEW_ROUTING', '0');
        const response = await request(`/qaap-dev/public/${SHARE}/`);
        expect(response.body).to.equal('control-plane');
    });
});
