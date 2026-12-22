// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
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
    let previewError: Error | undefined;
    let autoEnabled = false;

    beforeEach(async () => {
        saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_DESKTOP = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        calls = [];
        previewError = undefined;
        const endpoint = new QaapLocalHandoffEndpoint() as unknown as Record<string, unknown>;
        endpoint.auth = {
            authenticate: () => ({ kind: 'skip', userLogin: '_dev' }),
            resolveUserLogin: () => '_dev',
            logSecurityEvent: () => undefined,
        };
        endpoint.store = {
            get: (id: string) => (id === 'conv-1' ? { id, ownerLogin: '_dev' } : undefined),
            conversations: new Map([['conv-1', { id: 'conv-1' }], ['child-1', { id: 'child-1', parentConversationId: 'conv-1' }], ['other', { id: 'other' }]]),
            updateHandoffConversation: (id: string) => { calls.push(`marker:${id}`); return undefined; },
        };
        endpoint.client = {
            lease: async (id: string) => { calls.push(`lease:${id}`); return { conversationId: id, state: 'cloud', epoch: 1, busy: false }; },
            bringBack: async (id: string) => { calls.push(`bring-back:${id}`); return { ok: true, state: 'local', epoch: 2 }; },
            preview: async (id: string) => {
                calls.push(`preview:${id}`);
                if (previewError) {
                    throw previewError;
                }
                return { ok: true, repoIdentity: 'github:octo/repo', changedFiles: 2, unpushedCommits: 0, bytes: 10, excluded: ['.env'], skipped: [] };
            },
        };
        endpoint.autoHandoff = {
            getSettings: () => ({ enabled: autoEnabled }),
            setSettings: async (settings: { enabled: boolean }) => { calls.push(`auto-settings:${settings.enabled}`); autoEnabled = settings.enabled; return { enabled: autoEnabled }; },
        };
        autoEnabled = false;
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
        // A manual bring-back ends the phone's remote control of the whole family, which moved as one.
        expect(calls).to.deep.equal(['lease:conv-1', 'bring-back:conv-1', 'marker:conv-1', 'marker:child-1']);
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

    const previewPath = '/qaap/api/cloud-handoff/conversations/conv-1/preview';
    const trusted = (extra: Record<string, string> = {}): Record<string, string> => ({ cookie: 'electron-token=valid', host: `localhost:${port}`, ...extra });

    it('previews a move (dry run) for the window only, as JSON only', async () => {
        const ok = await request(port, { method: 'POST', path: previewPath, body: '{}', headers: trusted({ 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }) });
        expect(ok.status).to.equal(200);
        expect(JSON.parse(ok.body)).to.include({ ok: true, changedFiles: 2, repoIdentity: 'github:octo/repo' });
        const noCookie = await request(port, { method: 'POST', path: previewPath, body: '{}', headers: { host: `localhost:${port}`, 'content-type': 'application/json' } });
        const rebinding = await request(port, { method: 'POST', path: previewPath, body: '{}', headers: trusted({ host: `evil.example:${port}`, 'content-type': 'application/json' }) });
        const crossSite = await request(port, { method: 'POST', path: previewPath, body: '{}', headers: trusted({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }) });
        const form = await request(port, { method: 'POST', path: previewPath, body: 'a=1', headers: trusted({ 'content-type': 'application/x-www-form-urlencoded' }) });
        const unknown = await request(port, { method: 'POST', path: '/qaap/api/cloud-handoff/conversations/conv-2/preview', body: '{}', headers: trusted({ 'content-type': 'application/json' }) });
        expect([noCookie.status, rebinding.status, crossSite.status, form.status, unknown.status]).to.deep.equal([403, 403, 403, 415, 404]);
        expect(calls).to.deep.equal(['preview:conv-1']);
        process.env.QAAP_CLOUD_HANDOFF = '0';
        const flagOff = await request(port, { method: 'POST', path: previewPath, body: '{}', headers: trusted({ 'content-type': 'application/json' }) });
        expect(flagOff.status).to.equal(404);
    });

    it('answers a refused preview with its code and the paths it is about', async () => {
        previewError = new QaapHandoffError('secrets_in_unpushed_commits', 'secret files', { paths: ['.env', 'id_rsa'] });
        const refused = await request(port, { method: 'POST', path: previewPath, body: '{}', headers: trusted({ 'content-type': 'application/json' }) });
        expect(refused.status).to.equal(422);
        expect(JSON.parse(refused.body)).to.deep.equal({ ok: false, error: 'secrets_in_unpushed_commits', message: 'secret files', paths: ['.env', 'id_rsa'] });
    });

    describe('auto-settings (automatic handoff opt-in)', () => {
        const settingsPath = '/qaap/api/cloud-handoff/auto-settings';

        it('reads and writes the opt-in for the window only, as JSON only', async () => {
            const headers = trusted({ 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' });
            const read = await request(port, { path: settingsPath, headers });
            expect([read.status, JSON.parse(read.body)]).to.deep.equal([200, { enabled: false }]);
            const written = await request(port, { method: 'PUT', path: settingsPath, body: '{"enabled":true}', headers });
            expect([written.status, JSON.parse(written.body)]).to.deep.equal([200, { enabled: true }]);
            expect(JSON.parse((await request(port, { path: settingsPath, headers })).body)).to.deep.equal({ enabled: true });
            expect(calls).to.deep.equal(['auto-settings:true']);
            const notBoolean = await request(port, { method: 'PUT', path: settingsPath, body: '{"enabled":"yes"}', headers });
            const form = await request(port, { method: 'PUT', path: settingsPath, body: 'enabled=true', headers: trusted({ 'content-type': 'application/x-www-form-urlencoded' }) });
            expect([notBoolean.status, form.status]).to.deep.equal([400, 400]);
            expect(calls).to.deep.equal(['auto-settings:true']);
        });

        it('refuses a missing cookie, a foreign Host and another site, and 404s off the desktop or with the flag off', async () => {
            const json = { 'content-type': 'application/json' };
            const noCookie = await request(port, { method: 'PUT', path: settingsPath, body: '{"enabled":true}', headers: { host: `localhost:${port}`, ...json } });
            const wrongCookie = await request(port, { path: settingsPath, headers: { cookie: 'electron-token=forged', host: `localhost:${port}` } });
            const rebinding = await request(port, { method: 'PUT', path: settingsPath, body: '{"enabled":true}', headers: trusted({ host: `evil.example:${port}`, ...json }) });
            const crossSite = await request(port, { method: 'PUT', path: settingsPath, body: '{"enabled":true}', headers: trusted({ ...json, 'sec-fetch-site': 'cross-site' }) });
            expect([noCookie.status, wrongCookie.status, rebinding.status, crossSite.status]).to.deep.equal([403, 403, 403, 403]);
            expect(calls).to.deep.equal([]);
            endpointFields.requestValidator = undefined;
            expect((await request(port, { path: settingsPath, headers: trusted() })).status).to.equal(403);
            process.env.QAAP_DESKTOP = '0';
            expect((await request(port, { path: settingsPath, headers: trusted() })).status).to.equal(404);
            process.env.QAAP_DESKTOP = '1';
            process.env.QAAP_CLOUD_HANDOFF = '0';
            expect((await request(port, { method: 'PUT', path: settingsPath, body: '{"enabled":true}', headers: trusted(json) })).status).to.equal(404);
            expect(calls).to.deep.equal([]);
        });
    });
});
