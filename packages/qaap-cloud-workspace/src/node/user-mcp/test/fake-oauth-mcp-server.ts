// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

interface RegisteredClient {
    readonly clientId: string;
    readonly redirectUris: readonly string[];
    readonly clientName?: string;
    readonly tokenEndpointAuthMethod?: string;
}

interface IssuedCode {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly challenge: string;
    readonly resource?: string;
}

interface TokenRecord {
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly clientId: string;
    expired: boolean;
    refreshUsed: boolean;
}

export interface FakeOAuthMcpServerOptions {
    /** Advertised as the protected resource's authorization server (default: this same server, like Fo). */
    readonly authorizationServerUrl?: string;
    /** Delay of every token-endpoint answer, to make concurrent refreshes overlap. */
    readonly tokenDelayMs?: number;
}

/**
 * One loopback HTTP server that is both an OAuth 2.1 authorization server (RFC 8414 metadata, RFC 7591
 * dynamic client registration, authorization-code + PKCE S256, rotating refresh tokens) and a protected MCP
 * resource (RFC 9728 metadata, a real SDK `Server` behind Streamable HTTP with a bearer check). It records
 * what happened so a test can assert on traffic, not only on outcomes.
 */
export class FakeOAuthMcpServer {

    readonly registrations: RegisteredClient[] = [];
    readonly authorizeRequests: Array<{ readonly clientId: string; readonly state: string; readonly challengeMethod: string; readonly resource?: string }> = [];
    readonly grants = { authorization_code: 0, refresh_token: 0 };
    readonly refreshFailures: string[] = [];
    readonly requestLog: Array<{ readonly method: string; readonly path: string }> = [];
    mcpRequests = 0;
    toolCalls = 0;

    protected readonly server: http.Server;
    protected readonly clients = new Map<string, RegisteredClient>();
    protected readonly codes = new Map<string, IssuedCode>();
    protected readonly tokens: TokenRecord[] = [];
    protected baseUrl = '';
    tokenDelayMs: number;

    constructor(protected readonly options: FakeOAuthMcpServerOptions = {}) {
        this.tokenDelayMs = options.tokenDelayMs ?? 0;
        this.server = http.createServer((req, res) => {
            this.route(req, res).catch(error => {
                res.statusCode = 500;
                res.end(String(error));
            });
        });
    }

    async start(): Promise<this> {
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
        this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
        return this;
    }

    async stop(): Promise<void> {
        this.server.closeAllConnections?.();
        await new Promise<void>(resolve => this.server.close(() => resolve()));
    }

    get url(): string {
        return this.baseUrl;
    }

    get mcpUrl(): string {
        return `${this.baseUrl}/mcp`;
    }

    get issuedTokenCount(): number {
        return this.tokens.length;
    }

    /** Every issued access token stops working (the next call gets 401); refresh tokens stay valid. */
    expireAccessTokens(): void {
        this.tokens.forEach(token => { token.expired = true; });
    }

    /** Access AND refresh tokens stop working: the user revoked the grant at the provider. */
    revokeGrants(): void {
        this.tokens.forEach(token => { token.expired = true; token.refreshUsed = true; });
    }

    /** What the "browser" does after the user approves: follow the authorization URL, return the redirect target. */
    async approve(authorizationUrl: string): Promise<string> {
        const response = await fetch(authorizationUrl, { redirect: 'manual' });
        const location = response.headers.get('location');
        if (response.status !== 302 || !location) {
            throw new Error(`The authorization endpoint did not redirect (${response.status}): ${await response.text()}`);
        }
        return location;
    }

    protected async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', this.baseUrl);
        this.requestLog.push({ method: req.method ?? 'GET', path: url.pathname });
        const authServer = this.options.authorizationServerUrl ?? this.baseUrl;
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
            return this.json(res, 200, { resource: this.mcpUrl, authorization_servers: [authServer], scopes_supported: ['mcp'], bearer_methods_supported: ['header'] });
        }
        if (url.pathname.startsWith('/.well-known/oauth-authorization-server') || url.pathname.startsWith('/.well-known/openid-configuration')) {
            return this.json(res, 200, {
                issuer: this.baseUrl,
                authorization_endpoint: `${this.baseUrl}/authorize`,
                token_endpoint: `${this.baseUrl}/token`,
                registration_endpoint: `${this.baseUrl}/register`,
                response_types_supported: ['code'],
                grant_types_supported: ['authorization_code', 'refresh_token'],
                code_challenge_methods_supported: ['S256'],
                token_endpoint_auth_methods_supported: ['none'],
                scopes_supported: ['mcp'],
            });
        }
        if (url.pathname === '/register' && req.method === 'POST') {
            return this.register(req, res);
        }
        if (url.pathname === '/authorize' && req.method === 'GET') {
            return this.authorize(url, res);
        }
        if (url.pathname === '/token' && req.method === 'POST') {
            return this.token(req, res);
        }
        if (url.pathname === '/mcp') {
            return this.mcp(req, res);
        }
        res.statusCode = 404;
        res.end('not found');
    }

    protected async register(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const body = JSON.parse(await this.readBody(req)) as { redirect_uris?: string[]; client_name?: string; token_endpoint_auth_method?: string };
        if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
            return this.json(res, 400, { error: 'invalid_redirect_uri' });
        }
        const client: RegisteredClient = {
            clientId: `client-${crypto.randomBytes(6).toString('hex')}`,
            redirectUris: body.redirect_uris,
            clientName: body.client_name,
            tokenEndpointAuthMethod: body.token_endpoint_auth_method,
        };
        this.clients.set(client.clientId, client);
        this.registrations.push(client);
        return this.json(res, 201, { ...body, client_id: client.clientId });
    }

    protected authorize(url: URL, res: http.ServerResponse): void {
        const params = url.searchParams;
        const client = this.clients.get(params.get('client_id') ?? '');
        const redirectUri = params.get('redirect_uri') ?? '';
        if (!client || !client.redirectUris.includes(redirectUri) || params.get('response_type') !== 'code') {
            res.statusCode = 400;
            res.end('bad authorization request');
            return;
        }
        const challenge = params.get('code_challenge') ?? '';
        const state = params.get('state') ?? '';
        this.authorizeRequests.push({ clientId: client.clientId, state, challengeMethod: params.get('code_challenge_method') ?? '', resource: params.get('resource') ?? undefined });
        const code = `code-${crypto.randomBytes(8).toString('hex')}`;
        this.codes.set(code, { clientId: client.clientId, redirectUri, challenge, resource: params.get('resource') ?? undefined });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        target.searchParams.set('state', state);
        res.statusCode = 302;
        res.setHeader('Location', target.toString());
        res.end();
    }

    protected async token(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const form = new URLSearchParams(await this.readBody(req));
        if (this.tokenDelayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, this.tokenDelayMs));
        }
        const grantType = form.get('grant_type');
        if (grantType === 'authorization_code') {
            const issued = this.codes.get(form.get('code') ?? '');
            this.codes.delete(form.get('code') ?? '');
            const verifier = form.get('code_verifier') ?? '';
            const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
            if (!issued || issued.clientId !== form.get('client_id') || issued.redirectUri !== form.get('redirect_uri') || issued.challenge !== expected) {
                return this.json(res, 400, { error: 'invalid_grant' });
            }
            this.grants.authorization_code++;
            return this.issue(res, issued.clientId);
        }
        if (grantType === 'refresh_token') {
            const refreshToken = form.get('refresh_token') ?? '';
            const record = this.tokens.find(token => token.refreshToken === refreshToken);
            if (!record || record.refreshUsed) {
                // Rotation: a refresh token works exactly once. A second use is what concurrent refreshes cause.
                this.refreshFailures.push(refreshToken);
                return this.json(res, 400, { error: 'invalid_grant' });
            }
            record.refreshUsed = true;
            this.grants.refresh_token++;
            return this.issue(res, record.clientId);
        }
        return this.json(res, 400, { error: 'unsupported_grant_type' });
    }

    protected issue(res: http.ServerResponse, clientId: string): void {
        const record: TokenRecord = {
            accessToken: `access-${crypto.randomBytes(12).toString('hex')}`,
            refreshToken: `refresh-${crypto.randomBytes(12).toString('hex')}`,
            clientId,
            expired: false,
            refreshUsed: false,
        };
        this.tokens.push(record);
        this.json(res, 200, {
            access_token: record.accessToken,
            refresh_token: record.refreshToken,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'mcp',
        });
    }

    protected async mcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
        const record = this.tokens.find(token => token.accessToken === bearer);
        if (!record || record.expired) {
            res.statusCode = 401;
            res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${this.baseUrl}/.well-known/oauth-protected-resource/mcp"`);
            res.end();
            return;
        }
        this.mcpRequests++;
        const body = req.method === 'POST' ? JSON.parse(await this.readBody(req)) : undefined;
        // Stateless Streamable HTTP: a fresh server and transport per request.
        const mcp = new Server({ name: 'fake-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: [{
                name: 'echo',
                description: 'Echoes the text back',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                annotations: { readOnlyHint: true },
            }],
        }));
        mcp.setRequestHandler(CallToolRequestSchema, async request => {
            this.toolCalls++;
            const text = String((request.params.arguments as { text?: unknown } | undefined)?.text ?? '');
            return { content: [{ type: 'text', text: `echo: ${text}` }] };
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => {
            void transport.close();
            void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
    }

    protected readBody(req: http.IncomingMessage): Promise<string> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk as Buffer));
            req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            req.on('error', reject);
        });
    }

    protected json(res: http.ServerResponse, status: number, body: unknown): void {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
    }
}
