// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MCPOAuthCallbackService } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-service';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapUserMcpKeyStore } from './qaap-user-mcp-key-store';
import {
    isQaapUserMcpCallbackPublic,
    QAAP_USER_MCP_OAUTH_CLIENT_NAME,
    QaapUserMcpAuthorizationCapture,
    QaapUserMcpOAuthClientProviderFactory,
    resolveQaapUserMcpCallbackUrl,
} from './qaap-user-mcp-oauth';
import { QaapUserMcpRegistry } from './qaap-user-mcp-registry';

describe('resolveQaapUserMcpCallbackUrl', () => {
    it('is https://<QAAP_PUBLIC_HOST>/mcp/oauth/callback', () => {
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: 'qaaq.dev' })).to.equal('https://qaaq.dev/mcp/oauth/callback');
    });

    it('accepts the host written with a scheme, a port or a path, and always serves https for a real host', () => {
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: ' https://qaaq.dev/some/path ' })).to.equal('https://qaaq.dev/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: 'http://qaaq.dev' })).to.equal('https://qaaq.dev/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: 'staging.qaaq.dev:8443' })).to.equal('https://staging.qaaq.dev:8443/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: 'QAAQ.dev' })).to.equal('https://qaaq.dev/mcp/oauth/callback');
    });

    it('keeps http only for a loopback host', () => {
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: 'http://localhost:3000' })).to.equal('http://localhost:3000/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: 'http://127.0.0.1:3000' })).to.equal('http://127.0.0.1:3000/mcp/oauth/callback');
    });

    it('prefers QAAP_OAUTH_PUBLIC_URL, which every tenant backend receives (QAAP_PUBLIC_HOST only reaches the control plane)', () => {
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_OAUTH_PUBLIC_URL: 'https://qaaq.dev' })).to.equal('https://qaaq.dev/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_OAUTH_PUBLIC_URL: 'https://staging.qaaq.dev/some/page?x=1', QAAP_PUBLIC_HOST: 'qaaq.dev' }))
            .to.equal('https://staging.qaaq.dev/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_OAUTH_PUBLIC_URL: 'https://qaaq.dev:8443' })).to.equal('https://qaaq.dev:8443/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_OAUTH_PUBLIC_URL: 'http://localhost:3000' })).to.equal('http://localhost:3000/mcp/oauth/callback');
    });

    it('ignores an unusable QAAP_OAUTH_PUBLIC_URL (not a URL, http on a real host, other scheme) and uses the next source', () => {
        for (const value of ['not a url', 'http://qaaq.dev', 'javascript:alert(1)', 'ftp://qaaq.dev']) {
            expect(resolveQaapUserMcpCallbackUrl({ QAAP_OAUTH_PUBLIC_URL: value, QAAP_PUBLIC_HOST: 'qaaq.dev' }), value).to.equal('https://qaaq.dev/mcp/oauth/callback');
            expect(resolveQaapUserMcpCallbackUrl({ QAAP_OAUTH_PUBLIC_URL: value }), value).to.equal('http://127.0.0.1:3000/mcp/oauth/callback');
        }
    });

    it('tells a public callback from one that would send the code to the user\'s own machine', () => {
        expect(isQaapUserMcpCallbackPublic('https://qaaq.dev/mcp/oauth/callback')).to.equal(true);
        for (const url of ['http://127.0.0.1:4873/mcp/oauth/callback', 'http://qaaq.dev/mcp/oauth/callback', 'https://localhost/mcp/oauth/callback',
            'https://127.0.0.1/mcp/oauth/callback', 'https://app.localhost/mcp/oauth/callback', 'nope']) {
            expect(isQaapUserMcpCallbackPublic(url), url).to.equal(false);
        }
    });

    it('falls back to the loopback address of this backend without a public host', () => {
        expect(resolveQaapUserMcpCallbackUrl({})).to.equal('http://127.0.0.1:3000/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ PORT: '4100' })).to.equal('http://127.0.0.1:4100/mcp/oauth/callback');
        expect(resolveQaapUserMcpCallbackUrl({ QAAP_PUBLIC_HOST: '   ' })).to.equal('http://127.0.0.1:3000/mcp/oauth/callback');
    });
});

describe('QaapUserMcpAuthorizationCapture', () => {
    it('captures the URL of an interactive flow and opens nothing', async () => {
        const capture = new QaapUserMcpAuthorizationCapture('https://qaaq.dev/mcp/oauth/callback', true);
        capture.allowInteractive(true);
        expect(capture.authorizationUrl).to.equal(undefined);
        await capture.openExternal('https://as.example.com/authorize?state=abc');
        expect(capture.authorizationUrl).to.equal('https://as.example.com/authorize?state=abc');
        expect(await capture.whenCaptured()).to.equal('https://as.example.com/authorize?state=abc');
        expect(await capture.getCallbackUrl()).to.equal('https://qaaq.dev/mcp/oauth/callback');
        expect(await capture.getEffectiveRedirectUrl()).to.equal('https://qaaq.dev/mcp/oauth/callback');
    });

    it('refuses to capture for a non-interactive flow, so a background start can never yield a URL', async () => {
        const capture = new QaapUserMcpAuthorizationCapture('https://qaaq.dev/mcp/oauth/callback', true);
        capture.allowInteractive(false);
        let failure: unknown;
        try {
            await capture.openExternal('https://as.example.com/authorize');
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.instanceOf(Error);
        expect(capture.authorizationUrl).to.equal(undefined);
        expect(capture.refused).to.equal(1);
    });

    it('refuses to hand a browser anything but a plain https URL (javascript:, data:, credentials, huge)', async () => {
        const refused = [
            'javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd', 'https://user:pw@as.example.com/authorize',
            'http://as.example.com/authorize', 'nope', `https://as.example.com/${'a'.repeat(9000)}`,
        ];
        for (const url of refused) {
            const capture = new QaapUserMcpAuthorizationCapture('https://qaaq.dev/mcp/oauth/callback', true);
            capture.allowInteractive(true);
            let failure: unknown;
            try {
                await capture.openExternal(url);
            } catch (error) {
                failure = error;
            }
            expect(failure, url.slice(0, 40)).to.be.instanceOf(Error);
            expect(capture.authorizationUrl, url.slice(0, 40)).to.equal(undefined);
        }
    });

    it('accepts plain http only outside strict mode', async () => {
        const strict = new QaapUserMcpAuthorizationCapture('https://qaaq.dev/mcp/oauth/callback', true);
        const local = new QaapUserMcpAuthorizationCapture('http://127.0.0.1:3000/mcp/oauth/callback', false);
        strict.allowInteractive(true);
        local.allowInteractive(true);
        let failure: unknown;
        try {
            await strict.openExternal('http://127.0.0.1:9000/authorize');
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.instanceOf(Error);
        await local.openExternal('http://127.0.0.1:9000/authorize');
        expect(local.authorizationUrl).to.equal('http://127.0.0.1:9000/authorize');
    });
});

describe('QaapUserMcpOAuthClientProviderFactory', () => {
    let tmpDir: string;
    let registry: QaapUserMcpRegistry;
    const connections = QaapSqliteConnectionRegistry.shared;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-oauth-'));
        registry = new QaapUserMcpRegistry({
            databasePath: path.join(tmpDir, 'user-mcp.sqlite'),
            cipher: new QaapSecretCipher(parseQaapSecretKeys(`k1:${Buffer.alloc(32, 3).toString('base64')}`)),
            connections,
        });
    });

    afterEach(() => {
        connections.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let created = 0;
    const build = (interactive: boolean, callbackService = new MCPOAuthCallbackService()): ReturnType<QaapUserMcpOAuthClientProviderFactory['create']> => {
        const server = registry.create('alice', { alias: `fo${created++}`, name: 'Fo', target: 'https://mcp.example.com/mcp', oauth: {} });
        const capture = new QaapUserMcpAuthorizationCapture('https://qaaq.dev/mcp/oauth/callback', true);
        const factory = new QaapUserMcpOAuthClientProviderFactory({ keyStore: new QaapUserMcpKeyStore(registry, 'alice'), callbackService, capture });
        return factory.create(server.id, 'https://mcp.example.com/mcp', {}, { interactive });
    };

    it('builds providers that register with the public callback under the product name, as a public PKCE client', async () => {
        const provider = await build(true);
        expect(provider.redirectUrl).to.equal('https://qaaq.dev/mcp/oauth/callback');
        expect(provider.clientMetadata).to.deep.include({
            client_name: QAAP_USER_MCP_OAUTH_CLIENT_NAME,
            redirect_uris: ['https://qaaq.dev/mcp/oauth/callback'],
            token_endpoint_auth_method: 'none',
        });
        provider.cancel();
    });

    it('gives each provider its own unguessable state, reserved in the shared callback service', async () => {
        const callbackService = new MCPOAuthCallbackService();
        const first = await build(true, callbackService);
        const second = await build(true, callbackService);
        expect(first.state()).to.match(/^[0-9a-f-]{36}$/);
        expect(first.state()).not.to.equal(second.state());
        first.cancel();
        second.cancel();
    });

    it('refuses the redirect of a non-interactive provider before it reaches the capture', async () => {
        const provider = await build(false);
        let failure: unknown;
        try {
            await provider.redirectToAuthorization(new URL('https://as.example.com/authorize'));
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.instanceOf(Error);
        provider.cancel();
    });
});
