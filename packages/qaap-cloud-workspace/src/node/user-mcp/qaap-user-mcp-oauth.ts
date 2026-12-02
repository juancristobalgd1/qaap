// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { domainToASCII } from 'node:url';
import { KeyStoreService } from '@theia/core/lib/common/key-store';
import { Deferred } from '@theia/core/lib/common/promise-util';
import { MCP_OAUTH_CALLBACK_PATH, MCPOAuthConfig, MCPOAuthFrontendDelegate, MCPOAuthFrontendDelegateClient } from '@theia/ai-mcp/lib/common/mcp-oauth';
import { MCPOAuthCallbackService } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-service';
import { MCPOAuthClientProvider } from '@theia/ai-mcp/lib/node/mcp-oauth-client-provider';
import { MCPOAuthClientProviderFactory } from '@theia/ai-mcp/lib/node/mcp-oauth-client-provider-factory';
import { deriveCredentialScope } from '@theia/ai-mcp/lib/node/mcp-oauth-keystore';
import type { OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

/** Product name shown on the authorization server's consent page (dynamic client registration `client_name`). */
export const QAAP_USER_MCP_OAUTH_CLIENT_NAME = 'Qaaq';

const MAX_AUTHORIZATION_URL_LENGTH = 8192;

/**
 * The redirect URI registered with every authorization server: `https://<QAAP_PUBLIC_HOST>/mcp/oauth/callback`.
 * The browser lands on the public host, the control plane forwards the request to the signed-in owner's
 * backend (the session cookie is `SameSite=Lax`, so it travels on this top-level GET) and the upstream
 * callback route there hands the `state` to the waiting flow. Without `QAAP_PUBLIC_HOST` (local development)
 * it is the loopback address of this backend.
 */
export function resolveQaapUserMcpCallbackUrl(env: NodeJS.ProcessEnv = process.env): string {
    const raw = env.QAAP_PUBLIC_HOST?.trim();
    if (raw) {
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
        try {
            const parsed = new URL(withScheme);
            const host = domainToASCII(parsed.hostname);
            if (host) {
                const local = host === 'localhost' || host === '127.0.0.1';
                const scheme = local && parsed.protocol === 'http:' ? 'http:' : 'https:';
                return `${scheme}//${host}${parsed.port ? `:${parsed.port}` : ''}${MCP_OAUTH_CALLBACK_PATH}`;
            }
        } catch {
            // Fall through to the local default.
        }
    }
    const port = Number.parseInt(env.PORT ?? '', 10);
    return `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : 3000}${MCP_OAUTH_CALLBACK_PATH}`;
}

/**
 * The "frontend delegate" of the gateway. Upstream, `openExternal` opens the authorization URL in the user's
 * browser; here nothing is opened: the URL is CAPTURED and handed back to the caller of `connect`, which is
 * the only party that can open a window inside a user gesture. The capture refuses non-interactive flows
 * (autostart, restore after a restart, tool calls), so a background start can never produce a URL.
 */
export class QaapUserMcpAuthorizationCapture implements MCPOAuthFrontendDelegate {

    protected url: string | undefined;
    protected readonly captured = new Deferred<string>();
    protected interactive = false;
    /** Number of authorization URLs refused because the flow was not interactive (for tests and diagnostics). */
    refused = 0;

    constructor(readonly callbackUrl: string, protected readonly strict: boolean) {
        // Nobody may be awaiting this when the flow ends without a URL.
        this.captured.promise.catch(() => undefined);
    }

    /** Set by the factory from the start's `interactive` flag. */
    allowInteractive(interactive: boolean): void {
        this.interactive = interactive;
    }

    /** The authorization URL the flow produced, if any. */
    get authorizationUrl(): string | undefined {
        return this.url;
    }

    /** Resolves with the URL when the flow produces one; never settles otherwise (race it with the start). */
    whenCaptured(): Promise<string> {
        return this.captured.promise;
    }

    async openExternal(url: string): Promise<void> {
        if (!this.interactive) {
            this.refused++;
            throw new Error('A non-interactive MCP start cannot request a sign-in.');
        }
        const problem = QaapUserMcpAuthorizationCapture.problemWith(url, this.strict);
        if (problem) {
            throw new Error(`The authorization URL was refused: ${problem}.`);
        }
        this.url = url;
        this.captured.resolve(url);
    }

    async getCallbackUrl(): Promise<string> {
        return this.callbackUrl;
    }

    async getEffectiveRedirectUrl(): Promise<string> {
        return this.callbackUrl;
    }

    setClient(_client: MCPOAuthFrontendDelegateClient): void {
        // No frontend client: the gateway talks to the browser through its own API.
    }

    disconnectClient(_client: MCPOAuthFrontendDelegateClient): void {
        // See setClient.
    }

    /**
     * Why `url` must not be handed to a browser. The user's browser will navigate to it, so anything but
     * `https` (`javascript:`, `data:`, `file:`) is refused, as is a URL with embedded credentials. Plain
     * `http` is accepted only outside the strict (hosted) mode.
     */
    static problemWith(url: string, strict: boolean): string | undefined {
        if (typeof url !== 'string' || url.length > MAX_AUTHORIZATION_URL_LENGTH) {
            return 'it is too long';
        }
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return 'it is not a URL';
        }
        if (parsed.username || parsed.password) {
            return 'it contains credentials';
        }
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && !strict)) {
            return 'it is not https';
        }
        return undefined;
    }
}

/** Upstream provider, registered under the product's name instead of "Theia MCP Client". */
export class QaapUserMcpOAuthClientProvider extends MCPOAuthClientProvider {
    override get clientMetadata(): OAuthClientMetadata {
        return { ...super.clientMetadata, client_name: QAAP_USER_MCP_OAUTH_CLIENT_NAME };
    }
}

export interface QaapUserMcpOAuthClientProviderFactoryDependencies {
    /** The owner's sealed store ({@link QaapUserMcpKeyStore}); one factory serves one owner and one server. */
    readonly keyStore: KeyStoreService;
    /** Shared with upstream's `/mcp/oauth/callback` route: it hands the callback's `state` to the waiting flow. */
    readonly callbackService: MCPOAuthCallbackService;
    readonly capture: QaapUserMcpAuthorizationCapture;
}

/**
 * Builds the OAuth providers of one gateway connection: tokens, discovery state and the dynamic client
 * registration go to the owner's sealed {@link QaapUserMcpKeyStore}, the redirect URI is the public callback
 * and the authorization URL is captured instead of opened. It is not DI-managed: the gateway creates one per
 * connection, so nothing is shared between users or servers.
 */
export class QaapUserMcpOAuthClientProviderFactory extends MCPOAuthClientProviderFactory {

    constructor(protected readonly dependencies: QaapUserMcpOAuthClientProviderFactoryDependencies) {
        super();
    }

    override async create(serverName: string, serverUrl: string, config: MCPOAuthConfig, options: { interactive: boolean }): Promise<MCPOAuthClientProvider> {
        const { keyStore, callbackService, capture } = this.dependencies;
        capture.allowInteractive(options.interactive);
        return new QaapUserMcpOAuthClientProvider({
            serverName,
            config,
            callbackUrl: capture.callbackUrl,
            stateValue: callbackService.createState(),
            credentialScope: deriveCredentialScope(serverUrl, config),
            keyStore,
            frontendDelegate: capture,
            callbackService,
            interactive: options.interactive,
        });
    }
}
