// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { QAAP_PLUGINS_API_PATH, QaapPluginError, QaapPluginErrorCode } from '../common/qaap-plugin-types';
import type { QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginEndpoint } from './qaap-plugin-endpoint';
import { QaapPluginInstaller } from './qaap-plugin-installer';

const FLAG = 'QAAP_PLUGINS';

describe('QaapPluginEndpoint', () => {
    let server: http.Server;
    let base: string;
    let previousFlag: string | undefined;
    let calls: string[];
    let nextError: QaapPluginErrorCode | undefined;
    let securityEvents: string[];

    const sessionHeader = 'x-test-session';
    const authenticate = (req: express.Request): QaapGithubAuthContext => {
        const who = req.headers[sessionHeader];
        if (who === 'token') {
            return { kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: {} as never, apiTokenId: 't1' };
        }
        return typeof who === 'string' ? { kind: 'authenticated', userLogin: who, sessionId: 's', session: {} as never } : { kind: 'unauthorized' };
    };
    const maybeFail = (): void => {
        if (nextError) {
            const code = nextError;
            nextError = undefined;
            throw new QaapPluginError(code, 'internal detail that must not leak');
        }
    };
    const fakeAuth = {
        authenticate,
        logSecurityEvent(event: string): void { securityEvents.push(event); },
    };
    const fakeCatalog = {
        listMarketplaces(owner: string): unknown[] { calls.push(`list-markets:${owner}`); return [{ name: 'mkt' }]; },
        async addMarketplace(owner: string, source: string): Promise<unknown> { calls.push(`add:${owner}:${source}`); maybeFail(); return { name: 'mkt' }; },
        removeMarketplace(owner: string, name: string): void { calls.push(`remove:${owner}:${name}`); maybeFail(); },
        async refreshMarketplace(owner: string, name: string): Promise<unknown> { calls.push(`refresh:${owner}:${name}`); maybeFail(); return { name }; },
        setMarketplaceEnabled(owner: string, name: string, enabled: boolean): unknown { calls.push(`enable:${owner}:${name}:${enabled}`); return { name, enabled }; },
        async getCatalog(owner: string, query: { tab?: string; q?: string }): Promise<unknown[]> { calls.push(`catalog:${owner}:${query.tab ?? ''}:${query.q ?? ''}`); return []; },
        listInstalled(owner: string): unknown[] { calls.push(`installed:${owner}`); return []; },
        capabilities(): unknown { return { localSources: false }; },
    };
    const fakeInstaller = {
        async details(owner: string, id: string): Promise<unknown> { calls.push(`details:${owner}:${id}`); maybeFail(); return { skills: [] }; },
        async install(owner: string, id: string): Promise<{ id: string; sha: string }> { calls.push(`install:${owner}:${id}`); maybeFail(); return { id, sha: 'x' }; },
        async update(owner: string, id: string): Promise<{ id: string; sha: string }> { calls.push(`update:${owner}:${id}`); return { id, sha: 'x' }; },
        async setEnabled(owner: string, id: string, enabled: boolean): Promise<{ id: string; enabled: boolean }> { calls.push(`plugin-enable:${owner}:${id}:${enabled}`); return { id, enabled }; },
        async uninstall(owner: string, id: string): Promise<void> { calls.push(`uninstall:${owner}:${id}`); },
    };

    beforeEach(async () => {
        previousFlag = process.env[FLAG];
        process.env[FLAG] = '1';
        calls = [];
        securityEvents = [];
        nextError = undefined;
        const endpoint = new QaapPluginEndpoint();
        Object.assign(endpoint, { auth: fakeAuth, catalog: fakeCatalog as unknown as QaapPluginCatalogService, installer: fakeInstaller as unknown as QaapPluginInstaller });
        const app = express();
        endpoint.configure(app as never);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${QAAP_PLUGINS_API_PATH}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        if (previousFlag === undefined) {
            delete process.env[FLAG];
        } else {
            process.env[FLAG] = previousFlag;
        }
    });

    const json = { 'content-type': 'application/json', 'x-test-session': 'alice' };

    async function call(method: string, route: string, options: { headers?: Record<string, string>; body?: unknown } = {}): Promise<{ status: number; body: any }> {
        const headers: Record<string, string> = { ...options.headers };
        let body: string | undefined;
        if (options.body !== undefined) {
            body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
        }
        const response = await fetch(`${base}${route}`, { method, headers, body });
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : undefined };
    }

    it('answers 404 on every route while QAAP_PLUGINS is off', async () => {
        delete process.env[FLAG];
        expect((await call('GET', '/catalog', { headers: { 'x-test-session': 'alice' } })).status).to.equal(404);
        expect((await call('POST', '/install', { headers: json, body: { id: 'a@b' } })).status).to.equal(404);
        expect(calls).to.deep.equal([]);
    });

    it('requires a signed-in owner and refuses API tokens', async () => {
        expect((await call('GET', '/marketplaces')).body.error).to.equal('unauthorized');
        expect((await call('GET', '/marketplaces', { headers: { 'x-test-session': 'token' } })).status).to.equal(403);
    });

    it('serves plugin icons only to a signed-in session, with private caching', async () => {
        const iconPath = `${base}/icons/claude-plugins-official/adobe-for-creativity.png`;
        const anonymous = await fetch(iconPath);
        expect(anonymous.status).to.equal(401);
        expect(anonymous.headers.get('content-type')).to.not.match(/image\/png/);
        const signedIn = await fetch(iconPath, { headers: { 'x-test-session': 'alice' } });
        expect(signedIn.status).to.equal(200);
        expect(signedIn.headers.get('content-type')).to.match(/^image\/png/);
        expect(signedIn.headers.get('x-content-type-options')).to.equal('nosniff');
        expect(signedIn.headers.get('cache-control')).to.equal('private, max-age=86400');
        await signedIn.arrayBuffer();
    });

    it('serves details only to the session owner under the plugin flag', async () => {
        const url = '/catalog/demo%40mkt/details';
        expect((await call('GET', url)).status).to.equal(401);
        expect((await call('GET', url, { headers: json })).body).to.deep.equal({ skills: [] });
        delete process.env[FLAG];
        expect((await call('GET', url, { headers: json })).status).to.equal(404);
        expect(calls).to.deep.equal(['details:alice:demo@mkt']);
    });

    it('lists marketplaces, the catalog and installed plugins for the session owner only', async () => {
        expect((await call('GET', '/marketplaces', { headers: json })).status).to.equal(200);
        const catalog = await call('GET', '/catalog?tab=public&q=test', { headers: json });
        expect(catalog.body).to.deep.equal({ entries: [] });
        await call('GET', '/installed', { headers: json });
        expect(calls).to.deep.equal(['list-markets:alice', 'catalog:alice:public:test', 'installed:alice']);
    });

    it('lower-cases the owner so one account is one key', async () => {
        await call('GET', '/installed', { headers: { ...json, 'x-test-session': 'Alice' } });
        expect(calls).to.deep.equal(['installed:alice']);
    });

    it('rejects an unknown tab, an oversized query and a non-JSON mutation', async () => {
        expect((await call('GET', '/catalog?tab=nope', { headers: json })).body.error).to.equal('invalid-input');
        expect((await call('GET', `/catalog?q=${'x'.repeat(301)}`, { headers: json })).body.error).to.equal('invalid-input');
        const plain = await call('POST', '/marketplaces', { headers: { 'content-type': 'text/plain', 'x-test-session': 'alice' }, body: 'source=o/r' });
        expect(plain.status).to.equal(415);
        expect(calls).to.deep.equal([]);
    });

    it('refuses cross-site mutations', async () => {
        const response = await call('POST', '/install', { headers: { ...json, 'sec-fetch-site': 'cross-site' }, body: { id: 'a@b' } });
        expect(response.status).to.equal(403);
        expect(response.body.error).to.equal('cross-site');
    });

    it('adds a marketplace and answers 201 with its summary', async () => {
        const response = await call('POST', '/marketplaces', { headers: json, body: { source: 'o/r', ref: 'main' } });
        expect(response.status).to.equal(201);
        expect(calls).to.deep.equal(['add:alice:o/r']);
        expect(securityEvents).to.deep.equal(['plugin_marketplace_add']);
    });

    it('maps service errors to statuses and never echoes the internal message', async () => {
        nextError = 'marketplace-exists';
        const duplicate = await call('POST', '/marketplaces', { headers: json, body: { source: 'o/r' } });
        expect(duplicate.status).to.equal(409);
        expect(duplicate.body).to.have.keys(['error', 'message']);
        expect(JSON.stringify(duplicate.body)).to.not.contain('internal detail');

        nextError = 'fetch-failed';
        expect((await call('POST', '/marketplaces/mkt/refresh', { headers: json })).status).to.equal(502);
    });

    it('installs, updates, toggles and uninstalls with the owner from the session', async () => {
        const install = await call('POST', '/install', { headers: json, body: { id: 'demo@mkt' } });
        expect(install.status).to.equal(201);
        expect((await call('POST', '/installed/demo%40mkt/update', { headers: json })).status).to.equal(200);
        expect((await call('PUT', '/installed/demo%40mkt', { headers: json, body: { enabled: false } })).status).to.equal(200);
        expect((await call('PUT', '/installed/demo%40mkt', { headers: json, body: { enabled: 'no' } })).status).to.equal(400);
        expect((await call('DELETE', '/installed/demo%40mkt', { headers: { 'x-test-session': 'alice' } })).body).to.deep.equal({ removed: true });
        expect(calls.filter(call => !call.startsWith('installed:'))).to.deep.equal([
            'install:alice:demo@mkt',
            'update:alice:demo@mkt',
            'plugin-enable:alice:demo@mkt:false',
            'uninstall:alice:demo@mkt',
        ]);
    });

    it('answers 409 for an install that is already present', async () => {
        nextError = 'already-installed';
        expect((await call('POST', '/install', { headers: json, body: { id: 'demo@mkt' } })).status).to.equal(409);
    });
});
