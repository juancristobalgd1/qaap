// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { DatabaseSync } from 'node:sqlite';
import * as express from '@theia/core/shared/express';
import { MCPOAuthCallbackService } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-service';
import { MCPOAuthCallbackResponder } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-responder';
import { MCPOAuthCallbackBackendContribution } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-backend-contribution';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapUserMcpConnectResult, QaapUserMcpStatus, QaapUserMcpStatusDetail } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpGateway, QaapUserMcpGatewayError, QaapUserMcpGatewayOptions, QaapUserMcpStatusChange } from './qaap-user-mcp-gateway';
import { QaapUserMcpRegistry, QaapUserMcpRegistryError } from './qaap-user-mcp-registry';
import { FakeOAuthMcpServer } from './test/fake-oauth-mcp-server';

const KEY = Buffer.alloc(32, 7).toString('base64');

/** What Node reports when the egress proxy refuses the CONNECT (see `QaapUserMcpEgressGuard.isProxyDenial`). */
const proxyDenial = (): Error => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Request was cancelled.'), {
        cause: Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), { name: 'AbortError', code: 'UND_ERR_ABORTED' }),
    }),
});

describe('QaapUserMcpGateway', function (): void {
    this.timeout(30_000);

    let tmpDir: string;
    let databasePath: string;
    let connections: QaapSqliteConnectionRegistry;
    let cipher: QaapSecretCipher;
    let registry: QaapUserMcpRegistry;
    let fake: FakeOAuthMcpServer;
    let callbackService: MCPOAuthCallbackService;
    let callbackServer: http.Server;
    let callbackUrl: string;
    let clock: number;
    const gateways: QaapUserMcpGateway[] = [];

    const gatewayWith = (overrides: Partial<QaapUserMcpGatewayOptions> = {}, over: { registry?: QaapUserMcpRegistry } = {}): QaapUserMcpGateway => {
        const gateway = new QaapUserMcpGateway({
            registry: over.registry ?? registry,
            callbackService,
            callbackUrl,
            strict: false,
            sweepTimer: false,
            connectTimeoutMs: 15_000,
            now: () => clock,
            ...overrides,
        });
        gateways.push(gateway);
        return gateway;
    };
    const registryAt = (): QaapUserMcpRegistry => new QaapUserMcpRegistry({ databasePath, cipher, connections });
    const addServer = (owner = 'alice', overrides: Partial<Parameters<QaapUserMcpRegistry['create']>[1]> = {}): ReturnType<QaapUserMcpRegistry['create']> =>
        registry.create(owner, { alias: 'fake', name: 'Fake', target: fake.mcpUrl, oauth: {}, ...overrides });
    const rawRows = <T>(sql: string): T[] => {
        const database = new DatabaseSync(databasePath, { readOnly: true });
        try {
            return database.prepare(sql).all() as unknown as T[];
        } finally {
            database.close();
        }
    };
    const waitFor = async (condition: () => boolean | Promise<boolean>, what: string): Promise<void> => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            if (await condition()) {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error(`Timed out waiting for ${what}`);
    };
    /** Connect, "approve in the browser" and wait until the gateway reports `connected`. */
    const signIn = async (gateway: QaapUserMcpGateway, owner: string, id: string): Promise<void> => {
        const result = await gateway.connect(owner, id);
        if (result.kind !== 'authorization') {
            throw new Error(`Expected an authorization URL, got ${result.kind}`);
        }
        const redirect = await fake.approve(result.authorizationUrl);
        const response = await fetch(redirect);
        expect(response.status, await response.clone().text()).to.equal(200);
        await waitFor(async () => (await gateway.status(owner, id)).state === 'connected', 'the server to connect');
    };

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-gateway-'));
        databasePath = path.join(tmpDir, 'user-mcp.sqlite');
        connections = QaapSqliteConnectionRegistry.shared;
        cipher = new QaapSecretCipher(parseQaapSecretKeys(`k1:${KEY}`));
        registry = registryAt();
        fake = await new FakeOAuthMcpServer().start();
        clock = Date.now();

        // The real upstream callback route, with no cookie handling of any kind: this is what the provider's
        // redirect reaches in a tenant backend (the Theia connection token is `SameSite=Strict` and never sent).
        callbackService = new MCPOAuthCallbackService();
        const responder = new MCPOAuthCallbackResponder();
        Object.assign(responder, { callbackService });
        const contribution = new MCPOAuthCallbackBackendContribution();
        Object.assign(contribution, { responder });
        const app = express();
        contribution.configure(app);
        callbackServer = http.createServer(app);
        await new Promise<void>(resolve => callbackServer.listen(0, '127.0.0.1', resolve));
        callbackUrl = `http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}/mcp/oauth/callback`;
    });

    afterEach(async () => {
        await Promise.all(gateways.splice(0).map(gateway => gateway.dispose()));
        callbackServer.closeAllConnections?.();
        await new Promise<void>(resolve => callbackServer.close(() => resolve()));
        await fake.stop();
        connections.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    describe("sign-in on the user's own computer", () => {
        const redirectOf = (result: QaapUserMcpConnectResult): string | null | undefined =>
            result.kind === 'authorization' ? new URL(result.authorizationUrl).searchParams.get('redirect_uri') : undefined;

        it('comes back to the port this backend listens on, also when the client was registered for another', async () => {
            const server = addServer();
            const elsewhere = gatewayWith({ callbackUrl: 'http://127.0.0.1:3000/mcp/oauth/callback' });
            expect(redirectOf(await elsewhere.connect('alice', server.id))).to.equal('http://127.0.0.1:3000/mcp/oauth/callback');
            await elsewhere.dispose();

            const gateway = gatewayWith({ callbackUrl: undefined });
            gateway.onStart(callbackServer);
            const result = await gateway.connect('alice', server.id);
            expect(redirectOf(result)).to.equal(callbackUrl);
            expect(fake.registrations.map(registration => registration.redirectUris)).to.deep.equal([['http://127.0.0.1:3000/mcp/oauth/callback'], [callbackUrl]]);
            await fetch(await fake.approve((result as { authorizationUrl: string }).authorizationUrl));
            await waitFor(async () => (await gateway.status('alice', server.id)).state === 'connected', 'the server to connect');
        });

        it('comes back to the address the desktop app opens for it', async () => {
            const server = addServer();
            const gateway = gatewayWith({ callbackUrl: undefined, callbackEndpoint: { getRedirectUrl: async () => 'http://127.0.0.1:28932/mcp/oauth/callback' } });
            gateway.onStart(callbackServer);
            expect(redirectOf(await gateway.connect('alice', server.id))).to.equal('http://127.0.0.1:28932/mcp/oauth/callback');
        });
    });

    describe('hosted sign-in', () => {
        it('discovers, registers, runs PKCE, exchanges the code and lists tools', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const events: QaapUserMcpStatusChange[] = [];
            gateway.onDidChangeStatus(event => events.push(event));

            expect((await gateway.status('alice', server.id)).state).to.equal('needs-sign-in');
            const result = await gateway.connect('alice', server.id);
            expect(result.kind).to.equal('authorization');
            if (result.kind !== 'authorization') {
                return;
            }
            const authorization = new URL(result.authorizationUrl);
            expect(authorization.origin).to.equal(fake.url);
            expect(authorization.searchParams.get('code_challenge_method')).to.equal('S256');
            expect(authorization.searchParams.get('redirect_uri')).to.equal(callbackUrl);
            expect(authorization.searchParams.get('resource')).to.equal(fake.mcpUrl);
            expect(result.status).to.include({ state: 'connecting', detail: QaapUserMcpStatusDetail.AWAITING_SIGN_IN });

            // Dynamic client registration used the product name and the public callback.
            expect(fake.registrations).to.have.length(1);
            expect(fake.registrations[0].redirectUris).to.deep.equal([callbackUrl]);
            expect(fake.registrations[0].clientName).to.equal('Qaaq');
            expect(fake.registrations[0].tokenEndpointAuthMethod).to.equal('none');

            // The "browser" follows the URL; the provider redirects to the callback route with code and state.
            const redirect = await fake.approve(result.authorizationUrl);
            expect(redirect.startsWith(callbackUrl)).to.equal(true);
            const response = await fetch(redirect);   // no cookie of any kind
            expect(response.status).to.equal(200);
            await waitFor(async () => (await gateway.status('alice', server.id)).state === 'connected', 'the server to connect');

            expect(fake.grants.authorization_code).to.equal(1);
            expect(await gateway.listTools('alice', server.id)).to.deep.equal([{
                name: 'echo',
                description: 'Echoes the text back',
                readOnlyHint: true,
                inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            }]);
            const called = await gateway.callTool('alice', server.id, 'echo', { text: 'hello' });
            expect(called.content).to.deep.equal([{ type: 'text', text: 'echo: hello' }]);
            expect((await gateway.status('alice', server.id)).toolCount).to.equal(1);

            // The events never carry the authorization URL, a code or a token.
            const eventText = JSON.stringify(events);
            expect(events.map(event => event.status?.state)).to.include('connected');
            for (const secret of ['code_challenge', result.authorizationUrl, authorization.searchParams.get('state')!, 'access-', 'refresh-']) {
                expect(eventText).not.to.contain(secret);
            }
        });

        it('runs a bounded call: a deadline and an abort signal reach the request', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);
            const bounded = await gateway.callTool('alice', server.id, 'echo', { text: 'bounded' }, { timeoutMs: 5_000 });
            expect(bounded.content).to.deep.equal([{ type: 'text', text: 'echo: bounded' }]);

            const controller = new AbortController();
            controller.abort();
            let rejected = false;
            await gateway.callTool('alice', server.id, 'echo', { text: 'never' }, { signal: controller.signal, timeoutMs: 5_000 }).catch(() => { rejected = true; });
            expect(rejected, 'an aborted call is not sent as if nothing happened').to.equal(true);
            // The session stays usable after an aborted call.
            const after = await gateway.callTool('alice', server.id, 'echo', { text: 'after' }, { timeoutMs: 5_000 });
            expect(after.content).to.deep.equal([{ type: 'text', text: 'echo: after' }]);
        });

        it('maps aliases to servers and keeps conversation attachments of this owner only', async () => {
            const server = addServer();
            const other = registry.create('alice', { alias: 'other', name: 'Other', target: 'https://example.com/other' });
            const gateway = gatewayWith();
            expect([...gateway.aliasMap('alice')].sort()).to.deep.equal([['fake', server.id], ['other', other.id]].sort());
            expect(gateway.setAttachments('alice', 'conv-1', [server.id])).to.deep.equal([server.id]);
            expect(gateway.getAttachments('alice', 'conv-1')).to.deep.equal([server.id]);
            expect(() => gateway.aliasMap('bob')).to.not.throw();   // not a tenant gateway: a different owner simply has no servers
            expect([...gateway.aliasMap('bob')]).to.deep.equal([]);
        });

        it('stores the tokens sealed, nothing in clear', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);

            const rows = rawRows<{ value: string }>('SELECT value FROM user_mcp_oauth');
            expect(rows.length).to.be.greaterThan(1);   // tokens, client information, discovery
            for (const row of rows) {
                expect(row.value.startsWith('qaapenc:')).to.equal(true);
                expect(row.value).not.to.contain('access-');
                expect(row.value).not.to.contain('refresh-');
            }
        });

        it('returns the same authorization URL while the sign-in page is still valid, without a second flow', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const first = await gateway.connect('alice', server.id);
            const second = await gateway.connect('alice', server.id);
            expect(first.kind).to.equal('authorization');
            expect(second.kind).to.equal('authorization');
            expect((second as { authorizationUrl: string }).authorizationUrl).to.equal((first as { authorizationUrl: string }).authorizationUrl);
            expect(fake.registrations).to.have.length(1);
        });

        it('answers connected, without a URL, for a server that is already connected', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);
            const again = await gateway.connect('alice', server.id);
            expect(again.kind).to.equal('connected');
            expect(fake.authorizeRequests).to.have.length(1);
        });

        it('rejects a callback with an unknown, replayed or missing state and changes nothing', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const result = await gateway.connect('alice', server.id);
            expect(result.kind).to.equal('authorization');
            const forged = await fetch(`${callbackUrl}?code=stolen-code&state=00000000-0000-4000-8000-000000000000`);
            expect(forged.status).to.equal(400);
            expect((await fetch(`${callbackUrl}?code=stolen-code`)).status).to.equal(400);
            expect((await fetch(callbackUrl)).status).to.equal(400);
            expect((await gateway.status('alice', server.id)).state).to.equal('connecting');
            expect(fake.grants.authorization_code).to.equal(0);

            // The real callback completes once; replaying it afterwards is refused.
            const redirect = await fake.approve((result as { authorizationUrl: string }).authorizationUrl);
            expect((await fetch(redirect)).status).to.equal(200);
            expect((await fetch(redirect)).status).to.equal(400);
            await waitFor(async () => (await gateway.status('alice', server.id)).state === 'connected', 'the server to connect');
            expect(fake.grants.authorization_code).to.equal(1);
        });

        it('reports needs-sign-in when the user denies the request at the provider', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const result = await gateway.connect('alice', server.id);
            const state = new URL((result as { authorizationUrl: string }).authorizationUrl).searchParams.get('state')!;
            const response = await fetch(`${callbackUrl}?error=access_denied&state=${state}`);
            expect(response.status).to.equal(400);
            await waitFor(async () => (await gateway.status('alice', server.id)).state === 'needs-sign-in', 'needs-sign-in');
        });
    });

    describe('non-interactive starts', () => {
        it('never produce a URL and never touch the authorization endpoint when there is nothing to sign in with', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const status = await gateway.ensureConnected('alice', server.id);
            expect(status.state).to.equal('needs-sign-in');
            expect(fake.authorizeRequests).to.have.length(0);
            expect(fake.registrations).to.have.length(0);
            expect(fake.mcpRequests).to.equal(0);
        });

        it('never produce a URL when the stored grant was revoked: the server needs a sign-in, nothing opens', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.disconnect('alice', server.id);
            fake.revokeGrants();

            const gateway = gatewayWith();
            const status = await gateway.ensureConnected('alice', server.id);
            expect(status.state).to.equal('needs-sign-in');
            expect(fake.authorizeRequests).to.have.length(1);   // only the interactive sign-in of the first gateway
            expect(fake.registrations).to.have.length(1);
            // The URL only ever comes out of an explicit connect.
            expect(JSON.stringify(status)).not.to.contain('authorize');
            const again = await gateway.connect('alice', server.id);
            expect(again.kind).to.equal('authorization');
        });
    });

    describe('refresh', () => {
        it('refreshes an expired access token by itself and the call succeeds', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);
            fake.expireAccessTokens();

            const called = await gateway.callTool('alice', server.id, 'echo', { text: 'after expiry' });
            expect(called.content).to.deep.equal([{ type: 'text', text: 'echo: after expiry' }]);
            expect(fake.grants.refresh_token).to.equal(1);
            expect(fake.refreshFailures).to.deep.equal([]);
            expect((await gateway.status('alice', server.id)).state).to.equal('connected');
        });

        it('shares one refresh between concurrent calls (a rotating refresh token works only once)', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);
            fake.tokenDelayMs = 150;
            fake.expireAccessTokens();

            const results = await Promise.all(Array.from({ length: 5 }, (_, index) =>
                gateway.callTool('alice', server.id, 'echo', { text: `call ${index}` })));
            expect(results.map(result => (result.content as Array<{ text: string }>)[0].text))
                .to.deep.equal(Array.from({ length: 5 }, (_, index) => `echo: call ${index}`));
            expect(fake.refreshFailures).to.deep.equal([]);
            expect(fake.grants.refresh_token).to.equal(1);
            expect((await gateway.status('alice', server.id)).state).to.equal('connected');
            // The tokens are still stored: the failure mode being prevented is "refresh fails → tokens deleted → signed out".
            expect(await gatewayWith().ensureConnected('alice', server.id)).to.include({ state: 'connected' });
        });
    });

    describe('restart', () => {
        it('reconnects by itself after the gateway restarts: Connected again, no interaction, no new registration', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.dispose();

            const second = gatewayWith({}, { registry: registryAt() });
            expect((await second.status('alice', server.id)).state).to.equal('disconnected');
            const status = await second.ensureConnected('alice', server.id);
            expect(status.state).to.equal('connected');
            expect(fake.authorizeRequests).to.have.length(1);
            expect(fake.registrations).to.have.length(1);
            expect(fake.grants.authorization_code).to.equal(1);
            const called = await second.callTool('alice', server.id, 'echo', { text: 'restarted' });
            expect(called.content).to.deep.equal([{ type: 'text', text: 'echo: restarted' }]);
        });

        it('refreshes silently when the access token expired while the gateway was down', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.dispose();
            fake.expireAccessTokens();

            const second = gatewayWith({}, { registry: registryAt() });
            expect((await second.ensureConnected('alice', server.id)).state).to.equal('connected');
            expect(fake.grants.refresh_token).to.equal(1);
            expect(fake.authorizeRequests).to.have.length(1);
        });

        it('restore() reconnects every enabled server that can start by itself and leaves the others alone', async () => {
            const signedIn = addServer('alice', { alias: 'one' });
            const needsSignIn = addServer('alice', { alias: 'two', name: 'Two' });
            const disabled = addServer('alice', { alias: 'three', name: 'Three', enabled: false });
            const first = gatewayWith();
            await signIn(first, 'alice', signedIn.id);
            await first.dispose();

            const second = gatewayWith();
            await second.restore('alice');
            expect((await second.status('alice', signedIn.id)).state).to.equal('connected');
            expect((await second.status('alice', needsSignIn.id)).state).to.equal('needs-sign-in');
            expect((await second.status('alice', disabled.id)).state).to.equal('disabled');
            expect(fake.authorizeRequests).to.have.length(1);
        });
    });

    describe('idle disconnect', () => {
        it('closes an idle session, keeps the tokens and reconnects silently on the next use', async () => {
            const server = addServer();
            const gateway = gatewayWith({ idleMs: 60_000 });
            await signIn(gateway, 'alice', server.id);

            clock += 30_000;
            expect(await gateway.sweepIdle()).to.equal(0);
            expect((await gateway.status('alice', server.id)).state).to.equal('connected');

            clock += 31_000;
            expect(await gateway.sweepIdle()).to.equal(1);
            expect(await gateway.status('alice', server.id)).to.include({ state: 'disconnected', detail: QaapUserMcpStatusDetail.IDLE });

            const called = await gateway.callTool('alice', server.id, 'echo', { text: 'woken' });
            expect(called.content).to.deep.equal([{ type: 'text', text: 'echo: woken' }]);
            expect(fake.authorizeRequests).to.have.length(1);
            expect((await gateway.status('alice', server.id)).state).to.equal('connected');
        });

        it('does not close a session with a call in flight', async () => {
            const server = addServer();
            const gateway = gatewayWith({ idleMs: 1_000 });
            await signIn(gateway, 'alice', server.id);
            clock += 5_000;
            // A call keeps `lastUsed` fresh as soon as it starts.
            const pending = gateway.callTool('alice', server.id, 'echo', { text: 'x' });
            expect(await gateway.sweepIdle()).to.equal(0);
            await pending;
        });
    });

    describe('disconnect and remove', () => {
        it('disconnect keeps the credentials; signOut deletes them', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);

            expect((await gateway.disconnect('alice', server.id)).state).to.equal('disconnected');
            expect(rawRows('SELECT 1 FROM user_mcp_oauth').length).to.be.greaterThan(0);
            expect((await gateway.ensureConnected('alice', server.id)).state).to.equal('connected');

            const signedOut = await gateway.disconnect('alice', server.id, { signOut: true });
            expect(signedOut.state).to.equal('needs-sign-in');
            expect(rawRows('SELECT 1 FROM user_mcp_oauth')).to.deep.equal([]);
            expect(registry.get('alice', server.id)).not.to.equal(undefined);
        });

        it('cancels a pending sign-in on disconnect: the late callback is refused and nothing connects', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const result = await gateway.connect('alice', server.id);
            const redirect = await fake.approve((result as { authorizationUrl: string }).authorizationUrl);
            await gateway.disconnect('alice', server.id);
            expect((await fetch(redirect)).status).to.equal(400);
            expect(fake.grants.authorization_code).to.equal(0);
            expect((await gateway.status('alice', server.id)).state).to.equal('needs-sign-in');
        });

        it('remove closes the session, deletes the credentials and announces the removal', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const events: QaapUserMcpStatusChange[] = [];
            gateway.onDidChangeStatus(event => events.push(event));
            await signIn(gateway, 'alice', server.id);

            expect(await gateway.remove('alice', server.id)).to.equal(true);
            expect(registry.get('alice', server.id)).to.equal(undefined);
            expect(rawRows('SELECT 1 FROM user_mcp_oauth')).to.deep.equal([]);
            expect(events[events.length - 1]).to.deep.include({ owner: 'alice', id: server.id, status: undefined });
            expect(await gateway.remove('alice', server.id)).to.equal(false);
        });
    });

    describe('egress', () => {
        it('reports egress-blocked:<host> when the proxy answers 403 to the CONNECT for the server', async () => {
            const server = addServer('alice', { target: 'https://blocked.example.com/mcp' });
            const calledHosts: string[] = [];
            const gateway = gatewayWith({
                fetch: async (url, init) => {
                    calledHosts.push(new URL(String(url)).hostname);
                    throw proxyDenial();
                    return fetch(url, init);   // eslint-disable-line no-unreachable
                },
            });
            const result = await gateway.connect('alice', server.id);
            expect(result.kind).to.equal('unavailable');
            const status = result.status;
            expect(status).to.include({ state: 'egress-blocked', detail: 'egress-blocked:blocked.example.com', blockedHost: 'blocked.example.com' });
            expect(QaapUserMcpStatusDetail.blockedHost(status.detail)).to.equal('blocked.example.com');
            // The server's own address is the user's choice, not something the remote side advertised.
            expect(status.blockedHostAdvertised).to.equal(undefined);
            expect(new Set(calledHosts)).to.deep.equal(new Set(['blocked.example.com']));
            expect((await gateway.list('alice')).servers[0].status.state).to.equal('egress-blocked');
        });

        it('reports the same for a server that starts without OAuth (headers only) when its host is blocked', async () => {
            const server = addServer('alice', { oauth: undefined, target: 'https://plain.blocked.example.org/mcp', headers: { Authorization: 'Bearer k' } });
            const gateway = gatewayWith({ fetch: async () => { throw proxyDenial(); } });
            const status = await gateway.ensureConnected('alice', server.id);
            expect(status).to.include({ state: 'egress-blocked', blockedHost: 'plain.blocked.example.org' });
        });

        it('reports the host of the authorization server when only that one is blocked', async () => {
            const asHost = 'login.blocked-as.example.net';
            await fake.stop();
            fake = await new FakeOAuthMcpServer({ authorizationServerUrl: `http://${asHost}` }).start();
            const server = addServer();
            const gateway = gatewayWith({
                fetch: async (url, init) => {
                    if (new URL(String(url)).hostname === asHost) {
                        throw proxyDenial();
                    }
                    return fetch(url, init);
                },
            });
            const result = await gateway.connect('alice', server.id);
            expect(result.kind).to.equal('unavailable');
            expect(result.status).to.include({ state: 'egress-blocked', blockedHost: asHost, detail: `egress-blocked:${asHost}` });
            // The host was named by the remote server's metadata, not configured: a UI must say so before offering to allow it.
            expect(result.status.blockedHostAdvertised).to.equal(true);
            expect(fake.authorizeRequests).to.have.length(0);
        });

        it('leaves the blocked state once the host is reachable again', async () => {
            const server = addServer();
            let blocked = true;
            const gateway = gatewayWith({
                fetch: async (url, init) => {
                    if (blocked) {
                        throw proxyDenial();
                    }
                    return fetch(url, init);
                },
            });
            expect((await gateway.connect('alice', server.id)).status.state).to.equal('egress-blocked');
            blocked = false;
            // An explicit Connect retries at once (the automatic retry waits out its backoff).
            const result = await gateway.connect('alice', server.id);
            expect(result.kind).to.equal('authorization');
            expect(result.status.state).to.equal('connecting');
        });

        it('does not retry a failing server on every call (backoff)', async () => {
            const server = addServer('alice', { oauth: undefined });
            let calls = 0;
            const gateway = gatewayWith({
                fetch: async () => {
                    calls++;
                    throw proxyDenial();
                },
            });
            await gateway.ensureConnected('alice', server.id);
            const afterFirst = calls;
            await gateway.ensureConnected('alice', server.id);
            await gateway.ensureConnected('alice', server.id);
            expect(calls).to.equal(afterFirst);
            clock += 31_000;
            await gateway.ensureConnected('alice', server.id);
            expect(calls).to.be.greaterThan(afterFirst);
        });

        it('strict mode never sends a request to a loopback, private or non-https endpoint, whatever the server advertises', async () => {
            const hosts: string[] = [];
            const resourceUrl = 'https://mcp.example.com/mcp';
            const gateway = gatewayWith({
                strict: true,
                tenantLogin: 'alice',
                requireProxy: false,
                callbackUrl: 'https://qaaq.dev/mcp/oauth/callback',
                fetch: async url => {
                    const target = new URL(String(url));
                    hosts.push(target.hostname);
                    if (target.pathname.startsWith('/.well-known/oauth-protected-resource')) {
                        const metadata = { resource: resourceUrl, authorization_servers: ['https://169.254.169.254'] };
                        return new Response(JSON.stringify(metadata), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    const challenge = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"';
                    return new Response('', { status: 401, headers: { 'WWW-Authenticate': challenge } });
                },
            });
            const server = addServer('alice', { target: resourceUrl });
            const result = await gateway.connect('alice', server.id);
            expect(result.kind).not.to.equal('authorization');
            expect(result.kind).not.to.equal('connected');
            expect(hosts).not.to.include('169.254.169.254');

            // A target that is itself unsafe is refused before any request at all.
            hosts.length = 0;
            for (const [index, target] of ['https://127.0.0.1/mcp', 'https://localhost/mcp', 'http://example.com/mcp', 'https://internal/mcp', 'https://10.0.0.5/mcp'].entries()) {
                const unsafe = registry.create('alice', { alias: `unsafe${index}`, name: target, target });
                const refused = await gateway.connect('alice', unsafe.id);
                expect(refused, target).to.deep.include({ kind: 'unavailable' });
                expect(refused.status).to.include({ state: 'needs-attention', detail: QaapUserMcpStatusDetail.INVALID_CONFIG });
            }
            expect(hosts).to.deep.equal([]);
        });
    });

    describe('entries that must not start', () => {
        const expectNoTraffic = (): void => {
            expect(fake.requestLog).to.deep.equal([]);
        };

        it('does not start a server whose secrets are unreadable and shows it as needing attention', async () => {
            const server = addServer('alice', { headers: { Authorization: 'Bearer x' } });
            const afterKeyLoss = new QaapUserMcpRegistry({
                databasePath,
                cipher: new QaapSecretCipher(parseQaapSecretKeys(`k2:${Buffer.alloc(32, 9).toString('base64')}`)),
                connections,
            });
            const gateway = gatewayWith({}, { registry: afterKeyLoss });
            const expected = { state: 'needs-attention', detail: QaapUserMcpStatusDetail.SECRETS_UNREADABLE };
            expect(await gateway.status('alice', server.id)).to.include(expected);
            expect((await gateway.connect('alice', server.id)).status).to.include(expected);
            expect(await gateway.ensureConnected('alice', server.id)).to.include(expected);
            expect(((await gateway.list('alice')).servers[0].server).secretsUnreadable).to.equal(true);
            expectNoTraffic();
        });

        it('does not start a server whose OAuth JSON is corrupt, and list() still works', async () => {
            const broken = addServer('alice', { alias: 'broken' });
            const healthy = addServer('alice', { alias: 'ok', name: 'Ok', oauth: undefined, target: `${fake.url}/never` });
            const database = new DatabaseSync(databasePath);
            database.prepare('UPDATE user_mcp_servers SET oauth = ? WHERE id = ?').run('{broken', broken.id);
            database.close();
            const gateway = gatewayWith();
            const views = (await gateway.list('alice')).servers;
            expect(views.map(view => view.server.id)).to.have.members([broken.id, healthy.id]);
            expect(views.find(view => view.server.id === broken.id)!.status).to.include({ state: 'needs-attention', detail: QaapUserMcpStatusDetail.SECRETS_UNREADABLE });
            expect((await gateway.ensureConnected('alice', broken.id)).state).to.equal('needs-attention');
            expect(fake.requestLog.filter(entry => entry.path === '/mcp')).to.deep.equal([]);
        });

        it('does not start an entry whose stored OAuth URLs are not https (rows from an older build or edited on disk)', async () => {
            const server = addServer();
            const database = new DatabaseSync(databasePath);
            database.prepare('UPDATE user_mcp_servers SET oauth = ? WHERE id = ?')
                .run(JSON.stringify({ authorizationServer: 'http://169.254.169.254/latest', resource: 'https://u:p@evil.example.com' }), server.id);
            database.close();
            const gateway = gatewayWith();
            expect(await gateway.ensureConnected('alice', server.id)).to.include({ state: 'needs-attention', detail: QaapUserMcpStatusDetail.INVALID_CONFIG });
            expect((await gateway.connect('alice', server.id)).kind).to.equal('unavailable');
            expectNoTraffic();
        });

        it('refuses a local (stdio) entry and a disabled one without any traffic', async () => {
            const local = registry.create('alice', { alias: 'local', name: 'Local', transport: 'stdio', target: 'npx some-server' });
            const off = addServer('alice', { alias: 'off', name: 'Off', enabled: false });
            const gateway = gatewayWith();
            expect(await gateway.status('alice', local.id)).to.include({ state: 'needs-attention', detail: QaapUserMcpStatusDetail.LOCAL_UNSUPPORTED });
            expect((await gateway.connect('alice', local.id)).kind).to.equal('unavailable');
            expect(await gateway.status('alice', off.id)).to.include({ state: 'disabled' });
            expect((await gateway.connect('alice', off.id)).kind).to.equal('unavailable');
            expectNoTraffic();
        });
    });

    describe('isolation between users', () => {
        it('serves only the tenant of a per-tenant backend', async () => {
            const alice = addServer('alice');
            const bob = addServer('bob', { alias: 'bobs', name: 'Bobs' });
            const gateway = gatewayWith({ tenantLogin: 'Alice' });
            expect((await gateway.status('ALICE', alice.id)).state).to.equal('needs-sign-in');
            for (const call of [
                () => gateway.list('bob'),
                () => gateway.status('bob', bob.id),
                () => gateway.connect('bob', bob.id),
                () => gateway.ensureConnected('bob', bob.id),
                () => gateway.disconnect('bob', bob.id, { signOut: true }),
                () => gateway.remove('bob', bob.id),
                () => Promise.resolve(gateway.forOwner('bob')),
            ]) {
                let failure: unknown;
                try {
                    await call();
                } catch (error) {
                    failure = error;
                }
                expect(failure).to.be.instanceOf(QaapUserMcpGatewayError);
                expect((failure as QaapUserMcpGatewayError).code).to.equal('forbidden');
            }
            expect(registry.get('bob', bob.id)).not.to.equal(undefined);
            expect(fake.requestLog).to.deep.equal([]);
        });

        it('keeps the servers and tokens of two owners apart when one gateway serves both', async () => {
            const alice = addServer('alice');
            const bob = addServer('bob');   // same alias is fine across owners
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', alice.id);

            expect((await gateway.status('bob', bob.id)).state).to.equal('needs-sign-in');
            // Bob cannot reach Alice's server by id.
            let failure: unknown;
            try {
                await gateway.connect('bob', alice.id);
            } catch (error) {
                failure = error;
            }
            expect((failure as { code?: string }).code).to.equal('not-found');
            expect((await gateway.status('alice', alice.id)).state).to.equal('connected');
            expect((await gateway.list('bob')).servers.map(view => view.server.id)).to.deep.equal([bob.id]);
        });

        it('forOwner() binds every operation to its owner', async () => {
            const alice = addServer('alice');
            const gateway = gatewayWith();
            const service = gateway.forOwner(' Alice ');
            expect((await service.list()).servers.map(view => view.server.id)).to.deep.equal([alice.id]);
            expect((await service.status(alice.id)).state).to.equal('needs-sign-in');
            expect((await service.connect(alice.id)).kind).to.equal('authorization');
            expect((await service.disconnect(alice.id)).state).to.equal('needs-sign-in');
            expect(await service.remove(alice.id)).to.equal(true);
        });
    });

    describe('the registry change that moves a server', () => {
        it('a replaced configuration replaces the live session', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);

            const other = await new FakeOAuthMcpServer().start();
            try {
                registry.update('alice', server.id, { target: other.mcpUrl, headers: {}, oauth: {} });
                // The tokens were dropped with the target and the old session is not reused for the new URL.
                expect((await gateway.status('alice', server.id)).state).to.equal('needs-sign-in');
                const result = await gateway.connect('alice', server.id);
                expect(result.kind).to.equal('authorization');
                expect(new URL((result as { authorizationUrl: string }).authorizationUrl).origin).to.equal(other.url);
            } finally {
                await gateway.dispose();
                await other.stop();
            }
        });
    });

    describe('hardening from the security review', () => {
        const strictOptions = (extra: Partial<QaapUserMcpGatewayOptions> = {}): Partial<QaapUserMcpGatewayOptions> => ({
            strict: true,
            tenantLogin: 'alice',
            requireProxy: false,
            callbackUrl: 'https://qaaq.dev/mcp/oauth/callback',
            ...extra,
        });

        it('a hosted process that is not a per-tenant backend refuses every owner (its callback table is shared between users)', async () => {
            const alice = addServer('alice');
            const calls: string[] = [];
            const gateway = gatewayWith({ strict: true, requireProxy: false, fetch: async url => { calls.push(String(url)); return new Response('', { status: 500 }); } });
            for (const call of [
                () => gateway.list('alice'),
                () => gateway.status('alice', alice.id),
                () => gateway.connect('alice', alice.id),
                () => gateway.ensureConnected('alice', alice.id),
                () => Promise.resolve(gateway.forOwner('alice')),
            ]) {
                let failure: unknown;
                try {
                    await call();
                } catch (error) {
                    failure = error;
                }
                expect((failure as QaapUserMcpGatewayError).code).to.equal('forbidden');
            }
            expect(calls).to.deep.equal([]);
        });

        it('a hosted gateway without the egress proxy does not reach out at all', async () => {
            const server = addServer('alice', { target: 'https://mcp.example.com/mcp' });
            const calls: string[] = [];
            const gateway = gatewayWith(strictOptions({ requireProxy: true, fetch: async url => { calls.push(String(url)); return new Response('', { status: 500 }); } }));
            const expected = { state: 'needs-attention', detail: QaapUserMcpStatusDetail.EGRESS_PROXY_MISSING };
            expect(await gateway.status('alice', server.id)).to.include(expected);
            expect((await gateway.connect('alice', server.id)).status).to.include(expected);
            expect(await gateway.ensureConnected('alice', server.id)).to.include(expected);
            expect(calls).to.deep.equal([]);
        });

        it('never starts a sign-in whose callback is not public (the code would go to the user\'s own machine)', async () => {
            const server = addServer('alice', { target: 'https://mcp.example.com/mcp' });
            const calls: string[] = [];
            for (const callbackUrl of ['http://127.0.0.1:4873/mcp/oauth/callback', 'http://qaaq.dev/mcp/oauth/callback']) {
                const gateway = gatewayWith(strictOptions({ callbackUrl, fetch: async url => { calls.push(String(url)); return new Response('', { status: 500 }); } }));
                const result = await gateway.connect('alice', server.id);
                expect(result.kind, callbackUrl).to.equal('unavailable');
                expect(result.status, callbackUrl).to.include({ state: 'needs-attention', detail: QaapUserMcpStatusDetail.CALLBACK_NOT_PUBLIC });
            }
            expect(calls).to.deep.equal([]);
        });

        it('does not start an entry with a static client secret and no explicit authorization server', async () => {
            const server = addServer('alice', { oauth: { clientId: 'c', clientSecret: 's3cret' } });
            const gateway = gatewayWith();
            expect(await gateway.status('alice', server.id)).to.include({ state: 'needs-attention', detail: QaapUserMcpStatusDetail.INVALID_CONFIG });
            expect((await gateway.connect('alice', server.id)).kind).to.equal('unavailable');
            expect(fake.requestLog).to.deep.equal([]);
            registry.update('alice', server.id, { oauth: { clientId: 'c', clientSecret: 's3cret', authorizationServer: fake.url.replace('http:', 'https:') } });
            expect((await gateway.status('alice', server.id)).detail).to.equal(undefined);
        });

        it('joins a second Connect to the first one instead of cancelling it', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const [first, second] = await Promise.all([gateway.connect('alice', server.id), gateway.connect('alice', server.id)]);
            expect(first.kind).to.equal('authorization');
            expect(second.kind).to.equal('authorization');
            expect((second as { authorizationUrl: string }).authorizationUrl).to.equal((first as { authorizationUrl: string }).authorizationUrl);
            expect(fake.registrations).to.have.length(1);
            // The one flow is still valid.
            const redirect = await fake.approve((first as { authorizationUrl: string }).authorizationUrl);
            expect((await fetch(redirect)).status).to.equal(200);
            await waitFor(async () => (await gateway.status('alice', server.id)).state === 'connected', 'the server to connect');
        });

        it('a sign-out is durable: a token refresh already in flight cannot write its answer back afterwards', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);
            const tokenPosts = (): number => fake.requestLog.filter(entry => entry.method === 'POST' && entry.path === '/token').length;
            const before = tokenPosts();
            fake.tokenDelayMs = 400;
            fake.expireAccessTokens();

            const call = gateway.callTool('alice', server.id, 'echo', { text: 'refreshing' }).then(() => undefined, () => undefined);
            await waitFor(() => tokenPosts() > before, 'the refresh request to reach the provider');
            await gateway.disconnect('alice', server.id, { signOut: true });
            await call;
            await waitFor(() => fake.grants.refresh_token === 1, 'the provider to answer the refresh');
            await new Promise(resolve => setTimeout(resolve, 300));

            expect(rawRows('SELECT 1 FROM user_mcp_oauth')).to.deep.equal([]);
            expect((await gateway.status('alice', server.id)).state).to.equal('needs-sign-in');
            expect((await gateway.ensureConnected('alice', server.id)).state).to.equal('needs-sign-in');
        });

        it('removing a server while it connects leaves nothing behind', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            const pending = gateway.connect('alice', server.id);
            await gateway.remove('alice', server.id);
            await pending.catch(() => undefined);
            expect(registry.get('alice', server.id)).to.equal(undefined);
            expect(rawRows('SELECT 1 FROM user_mcp_oauth')).to.deep.equal([]);
            let failure: unknown;
            try {
                await gateway.connect('alice', server.id);
            } catch (error) {
                failure = error;
            }
            expect((failure as { code?: string }).code).to.equal('not-found');
        });
    });

    describe('concurrent starts and disconnects (Codex review of #635)', () => {
        interface GatewayInternals {
            entries: Map<string, { connection?: unknown; generation?: number; starting?: Promise<void> }>;
            startConnection: (...args: unknown[]) => unknown;
        }
        const internals = (gateway: QaapUserMcpGateway): GatewayInternals => gateway as unknown as GatewayInternals;
        const countStarts = (gateway: QaapUserMcpGateway): (() => number) => {
            let starts = 0;
            const target = internals(gateway);
            const original = target.startConnection.bind(gateway);
            target.startConnection = (...args: unknown[]) => {
                starts++;
                return original(...args);
            };
            return () => starts;
        };
        const liveConnection = (gateway: QaapUserMcpGateway, owner: string, id: string): unknown =>
            internals(gateway).entries.get(`${owner}\n${id}`)?.connection;

        it('two concurrent non-interactive starts of one server share a single connection and a single refresh', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.dispose();
            // A restart with an expired access token: every connection that starts would refresh the same rotating token.
            fake.expireAccessTokens();
            fake.tokenDelayMs = 120;

            const second = gatewayWith({}, { registry: registryAt() });
            const starts = countStarts(second);
            const statuses = await Promise.all([1, 2, 3].map(() => second.ensureConnected('alice', server.id)));
            expect(statuses.map(status => status.state)).to.deep.equal(['connected', 'connected', 'connected']);
            expect(starts()).to.equal(1);
            expect(fake.grants.refresh_token).to.equal(1);
            expect(fake.refreshFailures).to.deep.equal([]);
            // The stored credentials survived: a later start still signs in by itself.
            expect(await gatewayWith().ensureConnected('alice', server.id)).to.include({ state: 'connected' });
        });

        it('a Connect and a non-interactive start racing for one server also share one attempt', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.dispose();

            const second = gatewayWith({}, { registry: registryAt() });
            const starts = countStarts(second);
            const [ensured, connected] = await Promise.all([second.ensureConnected('alice', server.id), second.connect('alice', server.id)]);
            expect(ensured.state).to.equal('connected');
            expect(connected.kind).to.equal('connected');
            expect(starts()).to.equal(1);
            expect(fake.authorizeRequests).to.have.length(1);
        });

        it('a Disconnect with sign-out that arrives while a Connect is still closing the previous connection leaves no connection and no credentials', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);
            // Connected is visible before the initial tool discovery finishes. Let that start settle before stopping it.
            await internals(gateway).entries.get(`alice\n${server.id}`)?.starting;
            // A stopped connection that takes a while to close, so the Connect is queued behind it.
            const stale = liveConnection(gateway, 'alice', server.id) as { stop(): Promise<void> };
            await stale.stop();
            const realStop = stale.stop.bind(stale);
            stale.stop = async () => {
                await new Promise(resolve => setTimeout(resolve, 80));
                await realStop();
            };
            const registrationsBefore = fake.registrations.length;
            const authorizationsBefore = fake.authorizeRequests.length;

            const connecting = gateway.connect('alice', server.id);
            const signingOut = gateway.disconnect('alice', server.id, { signOut: true });
            const [result] = await Promise.all([connecting, signingOut]);

            expect(result.kind).to.equal('unavailable');
            expect(liveConnection(gateway, 'alice', server.id)).to.equal(undefined);
            expect(rawRows('SELECT 1 FROM user_mcp_oauth')).to.deep.equal([]);
            expect(fake.registrations).to.have.length(registrationsBefore);
            expect(fake.authorizeRequests).to.have.length(authorizationsBefore);
            expect((await gateway.status('alice', server.id)).state).to.equal('needs-sign-in');
            // Nothing is left half-started: a new Connect begins a fresh sign-in.
            expect((await gateway.connect('alice', server.id)).kind).to.equal('authorization');
        });

        it('a Disconnect with sign-out that arrives while a non-interactive start is queued cancels it', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.dispose();

            const requestsBefore = fake.mcpRequests;
            const second = gatewayWith({}, { registry: registryAt() });
            const ensuring = second.ensureConnected('alice', server.id);
            const signingOut = second.disconnect('alice', server.id, { signOut: true });
            const [status] = await Promise.all([ensuring, signingOut]);

            expect(status.state).not.to.equal('connected');
            expect(liveConnection(second, 'alice', server.id)).to.equal(undefined);
            expect(rawRows('SELECT 1 FROM user_mcp_oauth')).to.deep.equal([]);
            expect(fake.mcpRequests).to.equal(requestsBefore);
            expect((await second.status('alice', server.id)).state).to.equal('needs-sign-in');
        });

        it('a Disconnect (without sign-out) cancels a queued start as well, and a later start works normally', async () => {
            const server = addServer();
            const first = gatewayWith();
            await signIn(first, 'alice', server.id);
            await first.dispose();

            const second = gatewayWith({}, { registry: registryAt() });
            const ensuring = second.ensureConnected('alice', server.id);
            const disconnecting = second.disconnect('alice', server.id);
            await Promise.all([ensuring, disconnecting]);
            expect(liveConnection(second, 'alice', server.id)).to.equal(undefined);
            expect((await second.ensureConnected('alice', server.id)).state).to.equal('connected');
        });
    });

    describe('adding and editing servers (settings UI)', () => {
        const liveConnection = (gateway: QaapUserMcpGateway, owner: string, id: string): unknown =>
            (gateway as unknown as { entries: Map<string, { connection?: unknown }> }).entries.get(`${owner}\n${id}`)?.connection;

        it('creates a server with a free alias derived from its name, and announces it', async () => {
            const gateway = gatewayWith();
            const events: QaapUserMcpStatusChange[] = [];
            gateway.onDidChangeStatus(event => events.push(event));

            const first = await gateway.create('alice', { name: 'My Server!', target: fake.mcpUrl, oauth: {} });
            const second = await gateway.create('alice', { name: 'My Server!', target: fake.mcpUrl, oauth: {} });

            expect(first.alias).to.equal('myserver');
            // Eight characters at most: the base is cut to make room for the number.
            expect(second.alias).to.equal('myserve2');
            expect(second.alias).to.not.equal(first.alias);
            expect(first).to.not.have.property('headers');
            expect(events.map(event => event.id)).to.deep.equal([first.id, second.id]);
            expect(events[0].status?.state).to.equal('needs-sign-in');
        });

        it('refuses a URL the gateway would never call, instead of storing a server that cannot connect', async () => {
            const gateway = gatewayWith({ strict: true, tenantLogin: 'alice', requireProxy: false });
            for (const target of ['http://mcp.example.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://internal/x']) {
                let error: unknown;
                try {
                    await gateway.create('alice', { name: 'Bad', target });
                } catch (caught) {
                    error = caught;
                }
                expect(error, target).to.be.instanceOf(QaapUserMcpRegistryError);
                expect((error as QaapUserMcpRegistryError).code, target).to.equal('url-not-allowed');
            }
            expect(registry.list('alice')).to.deep.equal([]);
        });

        it('tells the UI whether local (command) servers can run here: not on a hosted or tenant backend', async () => {
            expect((await gatewayWith({ strict: false }).list('alice')).localServers).to.equal(true);
            expect((await gatewayWith({ strict: true, tenantLogin: 'alice', requireProxy: false }).list('alice')).localServers).to.equal(false);
        });

        it('never stores a local server through this path', async () => {
            const gateway = gatewayWith();
            const created = await gateway.create('alice', { name: 'Local', target: fake.mcpUrl, transport: 'stdio' });
            expect(created.transport).to.equal('http');
        });

        it('switching a server off closes its live session; switching it on lets it connect again', async () => {
            const server = addServer();
            const gateway = gatewayWith();
            await signIn(gateway, 'alice', server.id);

            const off = await gateway.update('alice', server.id, { enabled: false });
            expect(off.enabled).to.equal(false);
            expect((await gateway.status('alice', server.id)).state).to.equal('disabled');
            expect(liveConnection(gateway, 'alice', server.id)).to.equal(undefined);

            await gateway.update('alice', server.id, { enabled: true });
            expect((await gateway.ensureConnected('alice', server.id)).state).to.equal('connected');
        });

        it('changing the policy keeps the session; changing the headers replaces it', async () => {
            const server = addServer('alice', { oauth: undefined, headers: { 'X-Key': 'one' } });
            const gateway = gatewayWith();
            await gateway.ensureConnected('alice', server.id);
            const before = liveConnection(gateway, 'alice', server.id);
            expect(before).to.not.equal(undefined);

            const summary = await gateway.update('alice', server.id, { policy: 'allow' });
            expect(summary.policy).to.equal('allow');
            expect(liveConnection(gateway, 'alice', server.id)).to.equal(before);

            await gateway.update('alice', server.id, { headers: { 'X-Key': 'two' } });
            await gateway.ensureConnected('alice', server.id);
            expect(liveConnection(gateway, 'alice', server.id)).to.not.equal(before);
        });

        it('serves only its tenant: another owner cannot add, edit or probe', async () => {
            const gateway = gatewayWith({ tenantLogin: 'alice' });
            for (const operation of [
                () => gateway.create('bob', { name: 'X', target: fake.mcpUrl }),
                () => gateway.update('bob', '11111111-2222-4333-8444-555555555555', { policy: 'allow' }),
                () => gateway.probe('bob', fake.mcpUrl),
                () => Promise.resolve(gateway.assertServesOwner('bob')),
            ]) {
                let error: unknown;
                try {
                    await operation();
                } catch (caught) {
                    error = caught;
                }
                expect(error).to.be.instanceOf(QaapUserMcpGatewayError);
                expect((error as QaapUserMcpGatewayError).code).to.equal('forbidden');
            }
        });
    });

    it('status helpers: safeDetail drops URL queries and control characters', () => {
        const detail: QaapUserMcpStatus['detail'] = QaapUserMcpGateway.safeDetail('Error on MCP startup: fetch https://example.com/mcp?api_key=s3cret&x=1\u0000\nfailed');
        expect(detail).to.equal('Error on MCP startup: fetch https://example.com/mcp failed');
        expect(QaapUserMcpGateway.safeDetail('x'.repeat(500))!.length).to.be.lessThan(210);
        expect(QaapUserMcpGateway.safeDetail('')).to.equal(undefined);
    });
});
