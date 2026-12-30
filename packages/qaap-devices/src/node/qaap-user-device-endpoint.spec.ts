// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as express from '@theia/core/shared/express';
import * as http from 'http';
import { AddressInfo } from 'net';
import { QAAP_USER_DEVICE_API_PATH } from '../common/qaap-device-protocol';
import { QaapUserDeviceEndpoint, QAAP_DEVICE_FRAME_REPEAT_MS } from './qaap-user-device-endpoint';
import type { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import type { QaapDeviceService } from './qaap-device-service';

interface TestResponse {
    readonly status: number;
    readonly body: unknown;
}

describe('QaapUserDeviceEndpoint', () => {

    let server: http.Server;
    let port: number;

    async function startWith(signedIn: boolean, pluginOn = true, devicesOn = true): Promise<void> {
        const endpoint = new QaapUserDeviceEndpoint();
        const auth = { authenticate: () => (signedIn ? { kind: 'user' } : { kind: 'unauthorized' }) };
        const devices = {
            isEnabled: () => devicesOn,
            config: async () => ({ enabled: false, platforms: [] }),
            list: async () => ({ enabled: true, hosts: [], devices: [], open: [] }),
            open: async () => ({ session: {}, device: {} }),
            close: async () => ({ closed: [] }),
            input: async () => undefined,
            listApps: async (deviceId: string) => ({ deviceId, apps: [{ id: 'com.example.app', name: 'Example' }] }),
            appAction: async () => undefined,
            installApp: async (req: { deviceId: string; path: string }) => ({ deviceId: req.deviceId, installed: true, appName: 'App.app' })
        };
        Object.assign(endpoint, {
            auth: auth as unknown as QaapGithubAuthGuard,
            devices: devices as unknown as QaapDeviceService,
            enablement: { isEnabledFor: async (): Promise<boolean> => pluginOn }
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        port = (server.address() as AddressInfo).port;
    }

    function request(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<TestResponse> {
        return new Promise<TestResponse>((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, method, path: `${QAAP_USER_DEVICE_API_PATH}${path}`, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
                let text = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { text += chunk; });
                res.on('end', () => {
                    let parsed: unknown = text;
                    try {
                        parsed = JSON.parse(text);
                    } catch {
                        // Not JSON: keep the text.
                    }
                    resolve({ status: res.statusCode ?? 0, body: parsed });
                });
            });
            req.on('error', reject);
            if (body !== undefined) {
                req.write(body);
            }
            req.end();
        });
    }

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it('reports enabled:false in config, and refuses list with "disabled", when the plugin is off for the account', async () => {
        await startWith(true, false);
        const config = await request('GET', '/config');
        expect(config.status).to.equal(200);
        expect((config.body as { enabled: boolean }).enabled).to.equal(false);
        const list = await request('GET', '/list');
        expect(list.status).to.equal(404);
        expect((list.body as { error: { code: string } }).error.code).to.equal('disabled');
    });

    it('lets close through when the plugin is off for the account, so a device left open can be closed', async () => {
        await startWith(true, false);
        const response = await request('POST', '/close', { 'content-type': 'application/json' }, '{}');
        expect(response.status).to.equal(200);
    });

    it('serves config to a same-origin signed-in request', async () => {
        await startWith(true);
        const response = await request('GET', '/config');
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.equal({ enabled: false, platforms: [] });
    });

    it('serves the same-origin request when Origin matches the loopback host', async () => {
        await startWith(true);
        const response = await request('GET', '/list', { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' });
        expect(response.status).to.equal(200);
    });

    it('refuses a cross-site Sec-Fetch-Site', async () => {
        await startWith(true);
        const response = await request('GET', '/config', { 'sec-fetch-site': 'cross-site' });
        expect(response.status).to.equal(403);
        expect(response.body).to.deep.include({ error: { code: 'forbidden', message: 'Device requests must come from the Qaaq window.' } });
    });

    it('refuses a foreign Origin', async () => {
        await startWith(true);
        const response = await request('GET', '/config', { origin: 'https://evil.example' });
        expect(response.status).to.equal(403);
    });

    it('refuses a non-loopback Host', async () => {
        await startWith(true);
        const response = await request('GET', '/config', { host: 'evil.example' });
        expect(response.status).to.equal(403);
    });

    it('tells the web app, on its public host, that devices are off', async () => {
        await startWith(true, true, false);
        const response = await request('GET', '/config', { host: 'qaaq.example', 'sec-fetch-site': 'same-origin' });
        expect(response.status).to.equal(200);
        expect((response.body as { enabled: boolean }).enabled).to.equal(false);
    });

    it('still refuses cross-site, foreign-origin and signed-out config requests where devices are off', async () => {
        await startWith(true, true, false);
        expect((await request('GET', '/config', { host: 'qaaq.example', 'sec-fetch-site': 'cross-site' })).status).to.equal(403);
        expect((await request('GET', '/config', { host: 'qaaq.example', origin: 'https://evil.example' })).status).to.equal(403);
        await new Promise<void>(resolve => server.close(() => resolve()));
        await startWith(false, true, false);
        expect((await request('GET', '/config', { host: 'qaaq.example' })).status).to.equal(401);
    });

    it('keeps the other routes loopback-only where devices are off', async () => {
        await startWith(true, true, false);
        expect((await request('GET', '/list', { host: 'qaaq.example' })).status).to.equal(403);
    });

    it('refuses a request that is not signed in', async () => {
        await startWith(false);
        const response = await request('GET', '/config');
        expect(response.status).to.equal(401);
    });

    it('requires a JSON content type for POST', async () => {
        await startWith(true);
        const response = await request('POST', '/open', { 'content-type': 'text/plain' }, '{}');
        expect(response.status).to.equal(400);
        expect(response.body).to.deep.include({ error: { code: 'invalid', message: 'Content-Type must be application/json.' } });
    });

    it('applies the same-origin check to POST routes too', async () => {
        await startWith(true);
        const response = await request('POST', '/open', { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, '{}');
        expect(response.status).to.equal(403);
    });

    it('accepts touch and swipe inputs and rejects invalid touch phases', async () => {
        await startWith(true);
        const touchOk = await request(
            'POST',
            '/input',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', kind: 'touch', phase: 'down', x: 0.5, y: 0.5 })
        );
        expect(touchOk.status).to.equal(200);
        const swipeOk = await request(
            'POST',
            '/input',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', kind: 'swipe', x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, durationMs: 160 })
        );
        expect(swipeOk.status).to.equal(200);
        const badPhase = await request(
            'POST',
            '/input',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', kind: 'touch', phase: 'bogus', x: 0.5, y: 0.5 })
        );
        expect(badPhase.status).to.equal(400);
    });

    it('accepts panel quick actions (back, appearance, text, key, textSize, rotate, openUrl, openSettings) and rejects unsafe URLs', async () => {
        await startWith(true);
        const validPayloads = [
            { deviceId: 'U1', kind: 'back' },
            { deviceId: 'U1', kind: 'appearance', mode: 'toggle' },
            { deviceId: 'U1', kind: 'text', text: 'hello', submit: true },
            { deviceId: 'U1', kind: 'key', key: 'enter' },
            { deviceId: 'U1', kind: 'textSize', direction: 'increment' },
            { deviceId: 'U1', kind: 'rotate' },
            { deviceId: 'U1', kind: 'openUrl', url: 'myapp://checkout?id=1' },
            { deviceId: 'U1', kind: 'openSettings' }
        ];
        for (const payload of validPayloads) {
            const res = await request('POST', '/input', { 'content-type': 'application/json' }, JSON.stringify(payload));
            expect(res.status, JSON.stringify(payload)).to.equal(200);
        }
        const badUrl = await request(
            'POST',
            '/input',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', kind: 'openUrl', url: 'not a url' })
        );
        expect(badUrl.status).to.equal(400);
        const emptyText = await request(
            'POST',
            '/input',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', kind: 'text', text: '' })
        );
        expect(emptyText.status).to.equal(400);
    });

    it('exposes authenticated same-origin /apps, /app-action and /install routes with input validation', async () => {
        await startWith(true);
        const appsOk = await request('GET', '/apps?deviceId=U1');
        expect(appsOk.status).to.equal(200);
        expect((appsOk.body as { apps: unknown[] }).apps).to.have.length(1);

        const appsBad = await request('GET', '/apps?deviceId=-bad');
        expect(appsBad.status).to.equal(400);

        const actionOk = await request(
            'POST',
            '/app-action',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', appId: 'com.example.app', action: 'relaunch' })
        );
        expect(actionOk.status).to.equal(200);

        const actionBad = await request(
            'POST',
            '/app-action',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', appId: 'bad;id', action: 'launch' })
        );
        expect(actionBad.status).to.equal(400);

        const installOk = await request(
            'POST',
            '/install',
            { 'content-type': 'application/json' },
            JSON.stringify({ deviceId: 'U1', path: '/tmp/App.app' })
        );
        expect(installOk.status).to.equal(200);

        const installCrossSite = await request(
            'POST',
            '/install',
            { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
            JSON.stringify({ deviceId: 'U1', path: '/tmp/App.app' })
        );
        expect(installCrossSite.status).to.equal(403);
    });
});

describe('QaapUserDeviceEndpoint frame stream', () => {

    it('writes the last frame once more after a quiet time, so the browser paints a still screen', async () => {
        const endpoint = new QaapUserDeviceEndpoint();
        let emit: ((frame: { data: Buffer; mimeType: string }) => unknown) | undefined;
        let disposed = false;
        Object.assign(endpoint, {
            devices: {
                checkStreamable: () => undefined,
                subscribeFrames: (_id: string, listener: (frame: { data: Buffer; mimeType: string }) => unknown) => {
                    emit = listener;
                    return { dispose: () => { disposed = true; } };
                }
            } as unknown as QaapDeviceService
        });
        const writes: string[] = [];
        let headersAt = -1;
        let onClose: (() => void) | undefined;
        const res = {
            writableEnded: false,
            destroyed: false,
            writeHead: () => { headersAt = writes.length; return res; },
            write: (chunk: Buffer) => { writes.push(chunk.toString('latin1')); return true; },
            end: () => undefined,
            on: (event: string, handler: () => void) => { if (event === 'close') { onClose = handler; } return res; },
            once: () => res
        };
        const req = { query: { deviceId: 'device-1' } };
        (endpoint as unknown as { startStream(req: unknown, res: unknown): void }).startStream(req, res);
        // The multipart headers go out before any frame (the service can hand the cached frame over synchronously).
        expect(headersAt).to.equal(0);
        emit!({ data: Buffer.from('A'), mimeType: 'image/jpeg' });
        expect(writes).to.have.length(1);
        emit!({ data: Buffer.from('B'), mimeType: 'image/jpeg' });
        expect(writes).to.have.length(2);
        await new Promise(resolve => setTimeout(resolve, QAAP_DEVICE_FRAME_REPEAT_MS + 60));
        // Only the latest frame is repeated, and only once.
        expect(writes).to.have.length(3);
        expect(writes[2]).to.equal(writes[1]);
        await new Promise(resolve => setTimeout(resolve, QAAP_DEVICE_FRAME_REPEAT_MS + 60));
        expect(writes).to.have.length(3);
        emit!({ data: Buffer.from('C'), mimeType: 'image/jpeg' });
        onClose!();
        await new Promise(resolve => setTimeout(resolve, QAAP_DEVICE_FRAME_REPEAT_MS + 60));
        expect(writes).to.have.length(4);
        expect(disposed).to.equal(true);
    });
});
