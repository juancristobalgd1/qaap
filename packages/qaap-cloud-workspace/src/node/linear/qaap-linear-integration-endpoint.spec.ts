// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapExternalIntegrationStore } from '../qaap-external-integration-store';
import { QaapLinearIntegrationEndpoint } from './qaap-linear-integration-endpoint';

interface FakeResponse {
    statusCode: number;
    body?: unknown;
    location?: string;
    status(code: number): FakeResponse;
    json(body: unknown): FakeResponse;
    end(): FakeResponse;
    redirect(code: number, location: string): void;
}

function response(): FakeResponse {
    const res: FakeResponse = {
        statusCode: 200,
        status(code: number) { res.statusCode = code; return res; },
        json(body: unknown) { res.body = body; return res; },
        end() { return res; },
        redirect(code: number, location: string) { res.statusCode = code; res.location = location; },
    };
    return res;
}

describe('QaapLinearIntegrationEndpoint', () => {
    const connections = new QaapSqliteConnectionRegistry();
    let dir: string;
    let store: QaapExternalIntegrationStore;
    let endpoint: QaapLinearIntegrationEndpoint;
    let sessionUser: { provider: string; login: string; githubId?: number } | undefined;
    let exchanged: Array<{ code: string; codeVerifier: string }>;
    let viewer: { id: string; name: string; organization: { id: string; name: string } };
    let authorizeParams: any[];

    const request = (overrides: Record<string, unknown> = {}): any => ({ method: 'POST', headers: { 'content-type': 'application/json' }, query: {}, params: {}, ...overrides });

    async function start(kind: 'install' | 'link'): Promise<string> {
        const res = response();
        await (endpoint as any).handleStart(request(), res, kind);
        expect(res.statusCode).to.equal(200);
        return new URL((res.body as { authorizeUrl: string }).authorizeUrl).searchParams.get('state')!;
    }

    async function callback(query: Record<string, string>): Promise<string> {
        const res = response();
        await (endpoint as any).handleCallback(request({ method: 'GET', query }), res);
        expect(res.statusCode).to.equal(303);
        return new URL(res.location!).searchParams.get('result')!;
    }

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-linear-endpoint-'));
        store = new QaapExternalIntegrationStore({
            databasePath: path.join(dir, 'integrations.sqlite'), connections, cipher: new QaapSecretCipher([{ kid: 'k', key: Buffer.alloc(32, 3) }]), env: {},
        });
        sessionUser = { provider: 'github', login: 'alice', githubId: 11 };
        exchanged = [];
        authorizeParams = [];
        viewer = { id: 'lin-alice', name: 'Alice', organization: { id: 'org-1', name: 'Acme' } };
        endpoint = new QaapLinearIntegrationEndpoint();
        const fields = endpoint as any;
        fields.config = {
            isEnabled: () => true,
            isConfigured: () => true,
            oauthClient: () => ({ clientId: 'client-1', clientSecret: 'secret' }),
            redirectUri: () => 'https://qaaq.test/qaap/api/integrations/linear/oauth/callback',
            settingsUrl: () => 'https://qaaq.test/?qaap_integration=linear',
        };
        fields.auth = {
            authenticate: () => sessionUser
                ? { kind: 'authenticated', session: { accessToken: 'gh', user: sessionUser }, sessionId: 's', userLogin: sessionUser.login }
                : { kind: 'unauthorized' },
        };
        fields.api = {
            authorizeUrl: (params: any) => {
                authorizeParams.push(params);
                return `https://linear.test/oauth/authorize?state=${encodeURIComponent(params.state)}`;
            },
            exchangeCode: async (_client: unknown, params: { code: string; codeVerifier: string }) => {
                exchanged.push(params);
                return { accessToken: `token-${params.code}`, refreshToken: 'refresh', expiresAt: 123 };
            },
            viewer: async () => viewer,
            revoke: async () => undefined,
        };
        fields.stores = { get: () => store };
    });

    afterEach(() => {
        connections.closeAll();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('installs the app for the account that started the flow, with PKCE and the app actor', async () => {
        const state = await start('install');
        expect(authorizeParams[0]).to.include({ actor: 'app', clientId: 'client-1' });
        expect(authorizeParams[0].scopes).to.include.members(['app:assignable', 'app:mentionable']);
        expect(await callback({ state, code: 'c1' })).to.equal('installed');
        expect(exchanged[0].codeVerifier).to.have.length.greaterThan(40);
        expect(store.getInstallation('linear', 'org-1')).to.include({ workspaceName: 'Acme', appUserId: 'lin-alice' });
        expect(store.openTokens('linear', 'org-1')?.accessToken).to.equal('token-c1');
    });

    it('accepts a state once, and never after ten minutes', async () => {
        const state = await start('install');
        expect(await callback({ state, code: 'c1' })).to.equal('installed');
        expect(await callback({ state, code: 'c2' })).to.equal('expired');
        const late = await start('install');
        const pending = (endpoint as any).pending as Map<string, { createdAt: number }>;
        for (const value of pending.values()) {
            value.createdAt -= 11 * 60 * 1000;
        }
        expect(await callback({ state: late, code: 'c3' })).to.equal('expired');
        expect(exchanged.map(entry => entry.code)).to.deep.equal(['c1']);
    });

    it('refuses a link that lands in another account\'s browser (the link CSRF)', async () => {
        store.saveInstallation({ source: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app', installedBy: { login: 'alice', githubId: 11 } }, { accessToken: 'a' });
        sessionUser = { provider: 'github', login: 'mallory', githubId: 66 };
        const state = await start('link');
        // Mallory sends the Linear link to Alice; Alice's browser carries Alice's session.
        sessionUser = { provider: 'github', login: 'alice', githubId: 11 };
        expect(await callback({ state, code: 'c1' })).to.equal('session-mismatch');
        expect(exchanged).to.deep.equal([]);
        expect(store.findLink('linear', 'org-1', 'lin-alice')).to.equal(undefined);
        sessionUser = undefined;
        const other = await start('link').catch(() => undefined);
        expect(other).to.equal(undefined);
    });

    it('links the Linear user to the account, only where Qaaq is installed', async () => {
        const state = await start('link');
        expect(authorizeParams[0]).to.include({ actor: 'user' });
        expect(authorizeParams[0].scopes).to.deep.equal(['read']);
        expect(await callback({ state, code: 'c1' })).to.equal('not-installed');
        store.saveInstallation({ source: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app', installedBy: { login: 'bob', githubId: 22 } }, { accessToken: 'a' });
        expect(await callback({ state: await start('link'), code: 'c2' })).to.equal('linked');
        expect(store.findLink('linear', 'org-1', 'lin-alice')?.owner).to.deep.equal({ login: 'alice', githubId: 11 });
    });

    it('tells the user when they declined on Linear', async () => {
        expect(await callback({ state: await start('link'), error: 'access_denied' })).to.equal('denied');
    });

    it('refuses mutations from another site and sessions without a GitHub account id', async () => {
        const res = response();
        await (endpoint as any).handleStart(request({ headers: { 'sec-fetch-site': 'same-site', 'content-type': 'application/json' } }), res, 'link');
        expect(res.statusCode).to.equal(403);
        sessionUser = { provider: 'github', login: 'alice' };
        const noId = response();
        await (endpoint as any).handleStart(request(), noId, 'link');
        expect(noId.statusCode).to.equal(403);
    });

    it('lets only the installer remove the app here', async () => {
        store.saveInstallation({ source: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app', installedBy: { login: 'bob', githubId: 22 } }, { accessToken: 'a' });
        const res = response();
        await (endpoint as any).handleUninstall(request({ method: 'DELETE', params: { workspaceId: 'org-1' } }), res);
        expect(res.statusCode).to.equal(403);
        sessionUser = { provider: 'github', login: 'bob', githubId: 22 };
        const ok = response();
        await (endpoint as any).handleUninstall(request({ method: 'DELETE', params: { workspaceId: 'org-1' } }), ok);
        expect(ok.statusCode).to.equal(204);
        expect(store.getInstallation('linear', 'org-1')).to.equal(undefined);
    });
});
