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
import type { OAuthClientInformationMixed, OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

/** Product name shown on the authorization server's consent page (dynamic client registration `client_name`). */
export const QAAP_USER_MCP_OAUTH_CLIENT_NAME = 'Qaaq';

const MAX_AUTHORIZATION_URL_LENGTH = 8192;

/**
 * The redirect URI registered with every authorization server: `https://<public host>/mcp/oauth/callback`.
 * The browser lands on the public host, the control plane forwards the request to the signed-in owner's
 * backend (the session cookie is `SameSite=Lax`, so it travels on this top-level GET) and the upstream
 * callback route there hands the `state` to the waiting flow.
 *
 * The public origin is `QAAP_OAUTH_PUBLIC_URL` (the explicit URL of the Qaap app; the orchestrator hands it to
 * every tenant backend), else `QAAP_PUBLIC_HOST` (only the control plane has it). Without either (local
 * development, the desktop) it is the loopback address of this backend, on the port it really listens on; {@link isQaapUserMcpCallbackPublic} tells the two apart.
 */
export function resolveQaapUserMcpCallbackUrl(env: NodeJS.ProcessEnv = process.env, listeningPort?: number): string {
    const explicit = env.QAAP_OAUTH_PUBLIC_URL?.trim();
    if (explicit) {
        try {
            const parsed = new URL(explicit);
            const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
            if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && local)) {
                return `${parsed.origin}${MCP_OAUTH_CALLBACK_PATH}`;
            }
        } catch {
            // Not a URL: fall through to the host name.
        }
    }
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
    const port = listeningPort ?? Number.parseInt(env.PORT ?? '', 10);
    return `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : 3000}${MCP_OAUTH_CALLBACK_PATH}`;
}

/**
 * Whether a provider's redirect can reach this backend from the user's browser: an `https` URL on a host that is
 * not loopback. A sign-in whose callback is a loopback address would send the authorization code to whatever
 * listens on the user's own machine, so a hosted gateway refuses to start one.
 */
export function isQaapUserMcpCallbackPublic(callbackUrl: string): boolean {
    try {
        const parsed = new URL(callbackUrl);
        return parsed.protocol === 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1' && !parsed.hostname.endsWith('.localhost');
    } catch {
        return false;
    }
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

    /**
     * A client registered for another address (this backend had another port) cannot sign in from here: the provider refuses the
     * redirect. For a sign-in it is registered again; a silent refresh keeps the client its tokens belong to.
     */
    override async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
        const client = await super.clientInformation();
        const redirects = client && 'redirect_uris' in client ? client.redirect_uris : undefined;
        return this.interactive && !this.config.clientId && Array.isArray(redirects) && redirects.length > 0 && !redirects.some(uri => String(uri) === this.callbackUrl)
            ? undefined : client;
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
