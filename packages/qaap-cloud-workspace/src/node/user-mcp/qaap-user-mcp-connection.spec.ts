// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MCPServerDescription, MCPServerStatus } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import { MCPOAuthClientProvider } from '@theia/ai-mcp/lib/node/mcp-oauth-client-provider';
import { MCPOAuthClientProviderFactory } from '@theia/ai-mcp/lib/node/mcp-oauth-client-provider-factory';
import { QaapUserMcpFetch } from './qaap-user-mcp-egress-guard';
import { QaapUserMcpConnection } from './qaap-user-mcp-connection';
import { SSEClientTransport, UnauthorizedError } from './qaap-user-mcp-sdk-transports.mjs';

describe('QaapUserMcpConnection SSE OAuth reconnect', () => {
    it('finishes OAuth and reconnects using Qaap SSE transports with the guarded factory configuration', async () => {
        const protectedFetch: QaapUserMcpFetch = async () => new Response('stubbed MCP response');
        const requestHeaders = { 'x-user-test-credential': 'factory-secret' };
        const description: MCPServerDescription = {
            name: 'fake MCP server',
            serverUrl: 'https://mcp.example.test/mcp',
            oauth: {},
            headers: requestHeaders,
        };
        const authProvider = {
            waitForAuthorization: async () => 'fake-authorization-code',
            cancel: () => undefined,
        } as unknown as MCPOAuthClientProvider;
        const oauthFactory = {
            create: async () => authProvider,
        } as unknown as MCPOAuthClientProviderFactory;
        const connection = new QaapUserMcpConnection(description, oauthFactory, protectedFetch);
        const sseTransports: SSEClientTransport[] = [];
        const finishAuthCodes: string[] = [];
        const connectTransports: unknown[] = [];
        const nativeCreateSSE = connection['createSSETransport'].bind(connection);
        connection['createSSETransport'] = (headers, provider) => {
            const transport = nativeCreateSSE(headers, provider);
            transport.finishAuth = async (code: string) => {
                finishAuthCodes.push(code);
            };
            sseTransports.push(transport);
            return transport;
        };

        let connectCount = 0;
        const client = {
            connect: async (transport: unknown) => {
                connectTransports.push(transport);
                connectCount++;
                if (connectCount === 1) {
                    throw new Error('force SSE fallback');
                }
                if (connectCount === 2) {
                    throw new UnauthorizedError('authorization required');
                }
            },
            close: async () => undefined,
        };
        connection['createClient'] = () => client as never;

        await connection.start();

        expect(connection.getStatus()).to.equal(MCPServerStatus.Connected);
        expect(connectCount).to.equal(3);
        expect(connectTransports).to.have.length(3);
        expect(sseTransports).to.have.length(2);
        expect(finishAuthCodes).to.deep.equal(['fake-authorization-code']);
        expect(connectTransports[1]).to.equal(sseTransports[0]);
        expect(connectTransports[2]).to.equal(sseTransports[1]);
        expect(sseTransports[0]).to.be.instanceOf(SSEClientTransport);
        expect(sseTransports[1]).to.be.instanceOf(SSEClientTransport);

        for (const transport of sseTransports) {
            expect(Reflect.get(transport, '_fetch')).to.equal(Reflect.get(connection, 'guardedFetch'));
            const configuredHeaders = Reflect.get(transport, '_requestInit').headers as HeadersInit;
            expect(new Headers(configuredHeaders).get('x-user-test-credential')).to.equal('factory-secret');
        }
    });
});
