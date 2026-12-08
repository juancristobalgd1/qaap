// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QaapLocalHandoffEndpoint } from './qaap-local-handoff-endpoint';

const ENV_KEYS = ['QAAP_CLOUD_HANDOFF', 'QAAP_DESKTOP', 'QAAP_TENANT_BACKEND_MODE'] as const;

function request(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end(options.body);
    });
}

describe('QaapLocalHandoffEndpoint (desktop routes for the window)', () => {
    let saved: Record<string, string | undefined>;
    let server: http.Server;
    let port: number;
    let calls: string[];
    let endpointFields: Record<string, unknown>;

    beforeEach(async () => {
        saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_DESKTOP = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        calls = [];
        const endpoint = new QaapLocalHandoffEndpoint() as unknown as Record<string, unknown>;
        endpoint.auth = {
            authenticate: () => ({ kind: 'skip', userLogin: '_dev' }),
            resolveUserLogin: () => '_dev',
            logSecurityEvent: () => undefined,
        };
        endpoint.store = { get: (id: string) => (id === 'conv-1' ? { id, ownerLogin: '_dev' } : undefined) };
        endpoint.client = {
            lease: async (id: string) => { calls.push(`lease:${id}`); return { conversationId: id, state: 'cloud', epoch: 1, busy: false }; },
            bringBack: async (id: string) => { calls.push(`bring-back:${id}`); return { ok: true, state: 'local', epoch: 2 }; },
        };
        endpointFields = endpoint;
        endpoint.requestValidator = { allowRequest: (req: http.IncomingMessage) => req.headers.cookie === 'electron-token=valid' };
        const app = express();
        app.use(json());
        (endpoint as unknown as QaapLocalHandoffEndpoint).configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    afterEach(async () => {
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
        await new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    });

    const leasePath = '/qaap/api/cloud-handoff/conversations/conv-1/lease';

    it('serves the window: security cookie, loopback host, same-origin', async () => {
        const ok = await request(port, { path: leasePath, headers: { cookie: 'electron-token=valid', host: `localhost:${port}`, 'sec-fetch-site': 'same-origin' } });
        expect(ok.status).to.equal(200);
        const back = await request(port, {
            method: 'POST', path: '/qaap/api/cloud-handoff/conversations/conv-1/bring-back', body: '{}',
            headers: { cookie: 'electron-token=valid', host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
        });
        expect(back.status).to.equal(200);
        expect(calls).to.deep.equal(['lease:conv-1', 'bring-back:conv-1']);
    });

    it('refuses requests without the security cookie, with a foreign Host (DNS rebinding) or from another site', async () => {
        const noCookie = await request(port, { path: leasePath, headers: { host: `localhost:${port}` } });
        const wrongCookie = await request(port, { path: leasePath, headers: { cookie: 'electron-token=forged', host: `localhost:${port}` } });
        const rebinding = await request(port, { path: leasePath, headers: { cookie: 'electron-token=valid', host: `attacker.example:${port}` } });
        const crossSite = await request(port, { path: leasePath, headers: { cookie: 'electron-token=valid', host: `localhost:${port}`, 'sec-fetch-site': 'cross-site' } });
        expect([noCookie.status, wrongCookie.status, rebinding.status, crossSite.status]).to.deep.equal([403, 403, 403, 403]);
        expect(calls).to.deep.equal([]);
    });

    it('refuses everything without a token validator (not the Electron backend), and answers 404 off the desktop', async () => {
        endpointFields.requestValidator = undefined;
        const noValidator = await request(port, { path: leasePath, headers: { cookie: 'electron-token=valid', host: `localhost:${port}` } });
        expect(noValidator.status).to.equal(403);
        process.env.QAAP_DESKTOP = '0';
        const offDesktop = await request(port, { path: leasePath, headers: { cookie: 'electron-token=valid', host: `localhost:${port}` } });
        expect(offDesktop.status).to.equal(404);
    });
});
