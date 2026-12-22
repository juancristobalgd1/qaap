// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import express = require('@theia/core/shared/express');
import * as http from 'http';
import * as net from 'net';
import { QaapPreviewShareProxyContribution } from './qaap-preview-share-proxy';
import { QAAP_PREVIEW_SHARE_SHIM_TAG } from './qaap-preview-share-headers';
import type { QaapPreviewShareEntry } from './qaap-preview-share-store';

const TOKEN = 'AbCdEfGh_123-xy';
const APP_CSP = "default-src 'self'";
const QAAP_PREVIEW_SHARE_SANDBOX_POLICY = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';

interface Reply {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

function listen(server: http.Server): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

function close(server: http.Server): Promise<void> {
    server.closeAllConnections();
    return new Promise(resolve => server.close(() => resolve()));
}

describe('QaapPreviewShareProxyContribution share hardening', () => {
    let app: http.Server;
    let appPort: number;
    let front: http.Server;
    let frontPort: number;
    /** Request headers the shared app received, one entry per request. */
    let received: http.IncomingHttpHeaders[];
    /** Per-test upstream answer; the default answer below is used when unset. */
    let respond: ((req: http.IncomingMessage, res: http.ServerResponse) => void) | undefined;

    beforeEach(async () => {
        received = [];
        respond = undefined;
        app = http.createServer((req, res) => {
            received.push(req.headers);
            if (respond) {
                respond(req, res);
                return;
            }
            res.writeHead(200, {
                'content-type': 'text/html',
                'content-security-policy': APP_CSP,
                'set-cookie': ['app_session=1; Path=/', 'theia-connection-token=planted; Path=/'],
                'service-worker-allowed': '/',
                'clear-site-data': '"cookies"',
            });
            res.end('<!doctype html><script type="module" src="app.js"></script>');
        });
        app.on('upgrade', (req, socket: net.Socket) => {
            received.push(req.headers);
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: ws=1; Path=/\r\n\r\n');
            socket.on('error', () => socket.destroy());
            socket.end();
        });
        appPort = await listen(app);

        const entry: QaapPreviewShareEntry = { token: TOKEN, port: appPort, createdAt: new Date().toISOString() };
        const contribution = new QaapPreviewShareProxyContribution();
        Object.assign(contribution, {
            shares: {
                resolve: async (token: string) => token === TOKEN ? entry : undefined,
                revoke: async () => undefined,
            },
            portRegistry: { ownerOf: () => undefined },
            targetHostResolver: { resolve: async () => '127.0.0.1' },
        });
        const expressApp = express();
        contribution.configure(expressApp);
        front = http.createServer(expressApp);
        contribution.onStart(front);
        frontPort = await listen(front);
    });

    afterEach(async () => {
        await close(front);
        await close(app);
    });

    function request(path: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET'): Promise<Reply> {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: frontPort, path, method, headers }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
            });
            req.on('error', reject);
            req.end();
        });
    }

    it('forwards no visitor credentials, Qaap markers or client identity to the app', async () => {
        await request(`/qaap-dev/public/${TOKEN}/app.js`, {
            cookie: 'qaap_sid=secret; app=1',
            authorization: 'Bearer visitor-token',
            'proxy-authorization': 'Basic abc',
            'x-qaap-tenant-assertion': 'forged',
            'x-theia-connection-token': 'forged',
            'x-forwarded-for': '203.0.113.9',
            'x-real-ip': '203.0.113.9',
        });
        const got = received[0];
        expect(got.cookie).to.equal(undefined);
        expect(got.authorization).to.equal(undefined);
        expect(got['proxy-authorization']).to.equal(undefined);
        expect(got['x-qaap-tenant-assertion']).to.equal(undefined);
        expect(got['x-theia-connection-token']).to.equal(undefined);
        expect(got['x-forwarded-for']).to.equal(undefined);
        expect(got['x-real-ip']).to.equal(undefined);
        expect(got.host).to.equal(`localhost:${appPort}`);
    });

    it('keeps the handshake headers the app needs on a plain request', async () => {
        await request(`/qaap-dev/public/${TOKEN}/app.js`, { accept: 'text/javascript', 'accept-encoding': 'gzip' });
        expect(received[0].accept).to.equal('text/javascript');
        expect(received[0]['accept-encoding']).to.equal('gzip');
    });

    it('returns none of the app Set-Cookie, Service-Worker-Allowed or Clear-Site-Data to the visitor', async () => {
        const reply = await request(`/qaap-dev/public/${TOKEN}/`);
        expect(reply.headers['set-cookie']).to.equal(undefined);
        expect(reply.headers['service-worker-allowed']).to.equal(undefined);
        expect(reply.headers['clear-site-data']).to.equal(undefined);
    });

    it('adds the sandbox policy as an extra CSP next to the app own policy', async () => {
        const reply = await request(`/qaap-dev/public/${TOKEN}/`);
        const csp = String(reply.headers['content-security-policy']);
        expect(csp).to.include(APP_CSP);
        expect(csp).to.include(QAAP_PREVIEW_SHARE_SANDBOX_POLICY);
        expect(csp).to.not.include('allow-same-origin');
        expect(csp).to.not.include('allow-popups-to-escape-sandbox');
        expect(csp).to.not.include('allow-top-navigation');
    });

    it('sets CORS for the share, no-referrer, nosniff and COOP on every response', async () => {
        const reply = await request(`/qaap-dev/public/${TOKEN}/`);
        expect(reply.headers['access-control-allow-origin']).to.equal('*');
        expect(reply.headers['access-control-allow-credentials']).to.equal(undefined);
        expect(reply.headers['referrer-policy']).to.equal('no-referrer');
        expect(reply.headers['x-content-type-options']).to.equal('nosniff');
        expect(reply.headers['cross-origin-opener-policy']).to.equal('same-origin');
    });

    it('refuses a service worker registration with 403 and never contacts the app', async () => {
        const reply = await request(`/qaap-dev/public/${TOKEN}/sw.js`, { 'service-worker': 'script' });
        expect(reply.status).to.equal(403);
        expect(received).to.have.length(0);
    });

    it('answers a CORS preflight itself and never contacts the app', async () => {
        const reply = await request(`/qaap-dev/public/${TOKEN}/app.js`, {
            origin: 'null',
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'x-test',
        }, 'OPTIONS');
        expect(reply.status).to.equal(204);
        expect(reply.headers['access-control-allow-origin']).to.equal('*');
        expect(reply.headers['access-control-allow-headers']).to.equal('x-test');
        expect(received).to.have.length(0);
    });

    it('keeps the same security headers on the failure response of an unknown share', async () => {
        const reply = await request('/qaap-dev/public/unknownxx/');
        expect(reply.status).to.equal(404);
        expect(String(reply.headers['content-security-policy'])).to.include(QAAP_PREVIEW_SHARE_SANDBOX_POLICY);
        expect(reply.headers['access-control-allow-origin']).to.equal('*');
        expect(reply.headers['x-content-type-options']).to.equal('nosniff');
    });

    function requestBytes(path: string, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: frontPort, path, headers }, res => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
            });
            req.on('error', reject);
            req.end();
        });
    }

    const DOCUMENT_HEADERS: http.OutgoingHttpHeaders = { accept: 'text/html', 'accept-encoding': 'gzip', 'sec-fetch-dest': 'document' };
    const HTML_PAGE = '<!doctype html><html><head><title>t</title></head><body>hi</body></html>';

    it('inserts the storage shim first in head, asks for identity encoding and drops the stale length and ETag', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(HTML_PAGE)), etag: '"stale"' });
            res.end(HTML_PAGE);
        };
        const reply = await request(`/qaap-dev/public/${TOKEN}/`, DOCUMENT_HEADERS);
        expect(received[0]['accept-encoding']).to.equal(undefined);
        expect(reply.body).to.equal(HTML_PAGE.replace('<head>', `<head>${QAAP_PREVIEW_SHARE_SHIM_TAG}`));
        expect(reply.headers['content-length']).to.equal(undefined);
        expect(reply.headers.etag).to.equal(undefined);
    });

    it('leaves non-UTF-8 bytes intact and streams a large document with the shim after its head tag', async () => {
        const bodyBytes = Buffer.concat([Buffer.from('<html><head>', 'latin1'), Buffer.alloc(300 * 1024, 0xff), Buffer.from('</head></html>', 'latin1')]);
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end(bodyBytes);
        };
        const reply = await requestBytes(`/qaap-dev/public/${TOKEN}/`, DOCUMENT_HEADERS);
        const at = '<html><head>'.length;
        const expected = Buffer.concat([bodyBytes.subarray(0, at), Buffer.from(QAAP_PREVIEW_SHARE_SHIM_TAG, 'utf8'), bodyBytes.subarray(at)]);
        expect(reply.body.equals(expected)).to.equal(true);
    });

    it('serves a page unchanged when its own CSP blocks inline scripts or it has no insertion point in 64 KB', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" });
            res.end(HTML_PAGE);
        };
        expect((await requestBytes(`/qaap-dev/public/${TOKEN}/`, DOCUMENT_HEADERS)).body.toString('utf8')).to.equal(HTML_PAGE);
        const plain = 'x'.repeat(70 * 1024);
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end(plain);
        };
        expect((await requestBytes(`/qaap-dev/public/${TOKEN}/`, DOCUMENT_HEADERS)).body.toString('utf8')).to.equal(plain);
    });

    it('does not inject into a range request, a non-200 page or an encoded page', async () => {
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end(HTML_PAGE);
        };
        const ranged = await requestBytes(`/qaap-dev/public/${TOKEN}/`, { ...DOCUMENT_HEADERS, range: 'bytes=0-9' });
        expect(ranged.body.toString('utf8')).to.equal(HTML_PAGE);
        respond = (_req, res) => {
            res.writeHead(404, { 'content-type': 'text/html' });
            res.end(HTML_PAGE);
        };
        expect((await requestBytes(`/qaap-dev/public/${TOKEN}/`, DOCUMENT_HEADERS)).body.toString('utf8')).to.equal(HTML_PAGE);
        respond = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
            res.end(HTML_PAGE);
        };
        expect((await requestBytes(`/qaap-dev/public/${TOKEN}/`, DOCUMENT_HEADERS)).body.toString('utf8')).to.equal(HTML_PAGE);
    });

    it('forwards a WebSocket handshake without credentials and strips Set-Cookie from the 101', async () => {
        const raw = await new Promise<string>((resolve, reject) => {
            const socket = net.connect({ host: '127.0.0.1', port: frontPort }, () => {
                socket.write([
                    `GET /qaap-dev/public/${TOKEN}/ws HTTP/1.1`,
                    `Host: 127.0.0.1:${frontPort}`,
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                    'Sec-WebSocket-Version: 13',
                    'Cookie: qaap_sid=secret',
                    '', '',
                ].join('\r\n'));
            });
            let data = '';
            socket.setEncoding('utf8');
            socket.on('data', chunk => { data += chunk; });
            socket.on('end', () => resolve(data));
            socket.on('close', () => resolve(data));
            socket.on('error', reject);
        });
        expect(raw).to.include('101');
        // Without both headers a browser rejects the handshake.
        expect(raw).to.match(/^connection: upgrade\r$/im);
        expect(raw).to.match(/^upgrade: websocket\r$/im);
        expect(raw.toLowerCase()).to.not.include('set-cookie');
        expect(received[0]['sec-websocket-key']).to.equal('dGhlIHNhbXBsZSBub25jZQ==');
        expect(received[0].cookie).to.equal(undefined);
    });
});
