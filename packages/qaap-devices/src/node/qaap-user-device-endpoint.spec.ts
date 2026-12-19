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
import { QaapUserDeviceEndpoint } from './qaap-user-device-endpoint';
import type { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import type { QaapDeviceService } from './qaap-device-service';

interface TestResponse {
    readonly status: number;
    readonly body: unknown;
}

describe('QaapUserDeviceEndpoint', () => {

    let server: http.Server;
    let port: number;

    async function startWith(signedIn: boolean): Promise<void> {
        const endpoint = new QaapUserDeviceEndpoint();
        const auth = { authenticate: () => (signedIn ? { kind: 'user' } : { kind: 'unauthorized' }) };
        const devices = {
            config: async () => ({ enabled: false, platforms: [] }),
            list: async () => ({ enabled: true, hosts: [], devices: [], open: [] }),
            open: async () => ({ session: {}, device: {} }),
            input: async () => undefined
        };
        Object.assign(endpoint, { auth: auth as unknown as QaapGithubAuthGuard, devices: devices as unknown as QaapDeviceService });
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
});
