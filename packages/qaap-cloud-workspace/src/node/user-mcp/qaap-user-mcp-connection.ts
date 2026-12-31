// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResult, CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { isRemoteMCPServerDescription, MCPServerDescription, MCPServerStatus } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import { MCPServer } from '@theia/ai-mcp/lib/node/mcp-server';
import { MCPOAuthClientProvider } from '@theia/ai-mcp/lib/node/mcp-oauth-client-provider';
import { MCPOAuthClientProviderFactory } from '@theia/ai-mcp/lib/node/mcp-oauth-client-provider-factory';
import { MCPOAuthCancelledError } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-service';
import { QaapUserMcpStatusDetail } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpEgressBlockedError, QaapUserMcpFetch, QaapUserMcpUnsafeUrlError } from './qaap-user-mcp-egress-guard';
import { SSEClientTransport } from './qaap-user-mcp-sdk-transports.mjs';

/**
 * One live MCP session of the gateway: upstream's `MCPServer` with every network call routed through the
 * gateway's guarded `fetch` (URL validation, egress-block detection, refresh single-flight). Only remote
 * (HTTP) descriptions are ever given to it; a stdio description is refused by the gateway before it gets here.
 *
 * `MCPServer` is reused as is for the transport choice (Streamable HTTP, then SSE), the OAuth handshake
 * (`finishAuth`, reconnect), the status machine and the steady-state error handling.
 */
export class QaapUserMcpConnection extends MCPServer {

    protected blockedHost: string | undefined;
    protected readonly guardedFetch: QaapUserMcpFetch;

    constructor(description: MCPServerDescription, oauthFactory: MCPOAuthClientProviderFactory, network: QaapUserMcpFetch) {
        super(description, oauthFactory);
        this.guardedFetch = async (url, init) => {
            try {
                return await network(url, init);
            } catch (error) {
                if (error instanceof QaapUserMcpEgressBlockedError) {
                    this.blockedHost = error.host;
                }
                throw error;
            }
        };
    }

    /**
     * Calls a tool with a deadline and an abort signal that reach the SDK request (upstream's `callTool` has
     * neither). The arguments are data for the server; nothing here interprets them.
     */
    async callToolBounded(
        toolName: string,
        args: Record<string, unknown>,
        options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
    ): Promise<CallToolResult> {
        return this.client.callTool(
            { name: toolName, arguments: args },
            CallToolResultSchema,
            { signal: options.signal, timeout: options.timeoutMs, maxTotalTimeout: options.timeoutMs },
        ) as Promise<CallToolResult>;
    }

    /** The host the egress proxy refused during the last start or call, if any. */
    getEgressBlockedHost(): string | undefined {
        return this.blockedHost;
    }

    /** Forgets a recorded block once a later call succeeded (the allowlist may have been widened meanwhile). */
    clearEgressBlock(): void {
        this.blockedHost = undefined;
    }

    protected override async doStart(options: { interactive: boolean }): Promise<void> {
        this.blockedHost = undefined;
        return super.doStart(options);
    }

    protected override async handleStartupError(error: unknown): Promise<void> {
        if (this.blockedHost && !(error instanceof MCPOAuthCancelledError)) {
            if (this.isStopped()) {
                return;
            }
            // `error` carries the stable `egress-blocked:<host>` code, not the SDK's wording (which can name URLs).
            this.error = QaapUserMcpStatusDetail.egressBlocked(this.blockedHost);
            await this.client.close();
            this.setStatus(MCPServerStatus.Errored);
            return;
        }
        return super.handleStartupError(error);
    }

    /** A blocked or refused destination is a configuration outcome: retrying over SSE would only repeat it. */
    protected override isIncompatibleAuthServerError(error: unknown): boolean {
        return error instanceof QaapUserMcpEgressBlockedError
            || error instanceof QaapUserMcpUnsafeUrlError
            || super.isIncompatibleAuthServerError(error);
    }

    protected override createStreamableHttpOptions(
        headers: Record<string, string> | undefined,
        authProvider: MCPOAuthClientProvider | undefined
    ): StreamableHTTPClientTransportOptions {
        return { ...super.createStreamableHttpOptions(headers, authProvider), fetch: this.guardedFetch };
    }

    protected override createSSETransport(headers: Record<string, string> | undefined, authProvider: MCPOAuthClientProvider | undefined): ReturnType<MCPServer['createSSETransport']> {
        if (!isRemoteMCPServerDescription(this.description)) {
            throw new Error('MCP SSE transport can only be created for remote servers.');
        }
        // The SDK builds the event-stream request itself from `fetch`, `requestInit.headers` and the auth provider.
        return new SSEClientTransport(new URL(this.description.serverUrl), {
            fetch: this.guardedFetch,
            ...(headers && { requestInit: { headers } }),
            ...(authProvider && { authProvider }),
        });
    }
}
