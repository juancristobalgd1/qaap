// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { nls } from '@theia/core/lib/common/nls';
import { json } from 'body-parser';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import {
    QAAP_USER_MCP_API_PATH,
    QAAP_USER_MCP_CONVERSATIONS_ROUTE,
    QaapUserMcpAttachments,
    QaapUserMcpStatusEvent,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpGateway, QaapUserMcpGatewayError, QaapUserMcpGatewayErrorCode } from './qaap-user-mcp-gateway';
import { QaapUserMcpRegistryError, QaapUserMcpRegistryErrorCode } from './qaap-user-mcp-registry';
import { QaapUserMcpRequests } from './qaap-user-mcp-requests';
import { QaapUserMcpSettingsMigration } from './qaap-user-mcp-settings-migration';

const SERVER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEARTBEAT_MS = 25_000;

/**
 * The user-facing text of every refusal, localized (`theia/qaap-cloud-workspace/userMcp/<key>`). The `code` that
 * travels next to it (`user-mcp-<code>`) is the stable contract for programs; the text is only for the person.
 * The registry's and the gateway's own messages are never passed through: they are for logs and tests, can name
 * fields or hosts, and are not localized.
 */
namespace QaapUserMcpMessages {
    export const signIn = (): string => nls.localize('theia/qaap-cloud-workspace/userMcp/signInFirst', 'Sign in first.');
    export const apiToken = (): string => nls.localize('theia/qaap-cloud-workspace/userMcp/apiTokenRefused',
        'API tokens cannot manage MCP servers; sign in with the browser.');
    export const crossSite = (): string => nls.localize('theia/qaap-cloud-workspace/userMcp/crossSiteRefused', 'Cross-site request refused.');
    export const jsonRequired = (): string => nls.localize('theia/qaap-cloud-workspace/userMcp/jsonRequired', 'Send the request as application/json.');
    export const unknownServer = (): string => nls.localize('theia/qaap-cloud-workspace/userMcp/unknownServer', 'Unknown MCP server.');

    export function registry(code: QaapUserMcpRegistryErrorCode): string {
        switch (code) {
            case 'not-found':
                return unknownServer();
            case 'invalid-owner':
                return signIn();
            case 'invalid-alias':
                return nls.localize('theia/qaap-cloud-workspace/userMcp/invalidAlias', 'The alias must be 1–8 lower-case letters or digits.');
            case 'alias-taken':
                return nls.localize('theia/qaap-cloud-workspace/userMcp/aliasTaken', 'Another MCP server already uses this alias.');
            case 'url-not-allowed':
                return nls.localize('theia/qaap-cloud-workspace/userMcp/urlNotAllowed',
                    'The server URL must be an https address on a public host.');
            case 'confirmation-required':
                return nls.localize('theia/qaap-cloud-workspace/userMcp/confirmationRequired',
                    'Changing the server URL requires entering its headers and OAuth settings again.');
            case 'invalid-input':
            default:
                return nls.localize('theia/qaap-cloud-workspace/userMcp/invalidInput', 'The MCP server settings are not valid.');
        }
    }

    export function gateway(code: QaapUserMcpGatewayErrorCode): string {
        return code === 'forbidden'
            ? nls.localize('theia/qaap-cloud-workspace/userMcp/forbidden', 'This workspace cannot use MCP servers of another user.')
            : nls.localize('theia/qaap-cloud-workspace/userMcp/notConnected', 'The MCP server is not connected.');
    }
}

/**
 * The browser's door to the user MCP gateway (`${QAAP_USER_MCP_API_PATH}`), served by the backend that runs the
 * owner's workspace (a per-tenant backend in production; the control plane proxies the path there, it is
 * deliberately not a control-plane path).
 *
 * - The owner is the authenticated session's login, never a request parameter. In a tenant backend that login
 *   is the proxy's HMAC assertion, and the gateway itself refuses any other owner.
 * - A personal API token does not count: agents never manage servers or start sign-ins.
 * - Mutations carry the same CSRF bar as the other cookie-authenticated mutations (`Sec-Fetch-Site` same-origin
 *   or `none`, else a JSON content type, which a cross-site page cannot send without a preflight).
 * - Responses carry no secret: servers go out as {@link QaapUserMcpRegistry.summarize} views and statuses are
 *   codes and short, URL-query-free texts. The authorization URL is returned to the caller that clicked Connect
 *   and to nobody else (it is not part of any list or event).
 *
 * The OAuth callback is NOT here: `/mcp/oauth/callback` is upstream's state-bound route, which must not require
 * Theia's `theia-connection-token` cookie (`SameSite=Strict`, it does not travel from the provider's redirect).
 */
@injectable()
export class QaapUserMcpEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapUserMcpGateway)
    protected readonly gateway: QaapUserMcpGateway;

    @inject(QaapUserMcpSettingsMigration)
    protected readonly migration: QaapUserMcpSettingsMigration;

    configure(app: Application): void {
        const base = QAAP_USER_MCP_API_PATH;
        app.use(base, json({ limit: '16kb' }));
        app.get(base, QaapAsyncRoute.wrap('qaap-user-mcp-list', (req, res) => this.handleList(req, res)));
        app.post(base, QaapAsyncRoute.wrap('qaap-user-mcp-create', (req, res) => this.handleCreate(req, res)));
        app.post(`${base}/probe`, QaapAsyncRoute.wrap('qaap-user-mcp-probe', (req, res) => this.handleProbe(req, res)));
        app.post(`${base}/migrate`, QaapAsyncRoute.wrap('qaap-user-mcp-migrate', (req, res) => this.handleMigrate(req, res)));
        app.patch(`${base}/:id`, QaapAsyncRoute.wrap('qaap-user-mcp-update', (req, res) => this.handleUpdate(req, res)));
        app.get(`${base}/events`, (req, res) => this.handleEvents(req, res));
        // Before the `/:id/...` routes: a conversation may be called anything, including `status`.
        app.get(`${base}${QAAP_USER_MCP_CONVERSATIONS_ROUTE}/:conversationId`,
            QaapAsyncRoute.wrap('qaap-user-mcp-attachments', (req, res) => this.handleGetAttachments(req, res)));
        app.put(`${base}${QAAP_USER_MCP_CONVERSATIONS_ROUTE}/:conversationId`,
            QaapAsyncRoute.wrap('qaap-user-mcp-attach', (req, res) => this.handlePutAttachments(req, res)));
        app.get(`${base}/:id/status`, QaapAsyncRoute.wrap('qaap-user-mcp-status', (req, res) => this.handleStatus(req, res)));
        app.post(`${base}/:id/connect`, QaapAsyncRoute.wrap('qaap-user-mcp-connect', (req, res) => this.handleConnect(req, res)));
        app.post(`${base}/:id/disconnect`, QaapAsyncRoute.wrap('qaap-user-mcp-disconnect', (req, res) => this.handleDisconnect(req, res)));
        app.delete(`${base}/:id`, QaapAsyncRoute.wrap('qaap-user-mcp-remove', (req, res) => this.handleRemove(req, res)));
    }

    protected async handleList(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => this.send(res, 200, await this.gateway.list(owner)));
        }
    }

    /** The servers attached to a conversation (the composer toggle); the agent turn of that conversation exposes them. */
    protected async handleGetAttachments(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => {
                const attachments: QaapUserMcpAttachments = { serverIds: this.gateway.getAttachments(owner, String(req.params.conversationId)) };
                this.send(res, 200, attachments);
            });
        }
    }

    protected async handlePutAttachments(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const serverIds = (req.body as { serverIds?: unknown } | undefined)?.serverIds;
        if (!Array.isArray(serverIds) || serverIds.some(id => typeof id !== 'string' || !SERVER_ID_PATTERN.test(id))) {
            res.status(400).json({ error: QaapUserMcpMessages.registry('invalid-input'), code: 'user-mcp-invalid-input' });
            return;
        }
        await this.answer(res, async () => {
            const conversationId = String(req.params.conversationId);
            const attached = this.gateway.setAttachments(owner, conversationId, serverIds as string[]);
            this.auth.logSecurityEvent('user_mcp_attach', { userLogin: owner, conversationId, serverCount: attached.length });
            const attachments: QaapUserMcpAttachments = { serverIds: attached };
            this.send(res, 200, attachments);
        });
    }

    protected async handleCreate(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => {
                const summary = await this.gateway.create(owner, QaapUserMcpRequests.create(req.body));
                this.auth.logSecurityEvent('user_mcp_create', { userLogin: owner, serverId: summary.id });
                this.send(res, 201, summary);
            });
        }
    }

    protected async handleUpdate(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (owner && id) {
            await this.answer(res, async () => {
                const summary = await this.gateway.update(owner, id, QaapUserMcpRequests.update(req.body));
                this.auth.logSecurityEvent('user_mcp_update', { userLogin: owner, serverId: id });
                this.send(res, 200, summary);
            });
        }
    }

    /** Calls the given URL once from the backend (never from the browser) to see whether it asks for a sign-in. */
    protected async handleProbe(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => {
                const url = (req.body as { url?: unknown } | undefined)?.url;
                if (typeof url !== 'string' || !url.trim() || url.length > 2048) {
                    throw new QaapUserMcpRegistryError('invalid-input', 'A server URL is required');
                }
                this.send(res, 200, await this.gateway.probe(owner, url));
            });
        }
    }

    /** One-time import of the legacy `ai-features.mcp.mcpServers` preference; safe to call on every start. */
    protected async handleMigrate(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => {
                this.gateway.assertServesOwner(owner);
                const result = this.migration.run(owner);
                if (result.imported > 0 || result.alreadyImported > 0 || result.failed > 0) {
                    // Counts only: the names are the person's own text and stay out of the log.
                    this.auth.logSecurityEvent('user_mcp_migrate', {
                        userLogin: owner, imported: result.imported, alreadyImported: result.alreadyImported, kept: result.kept, failed: result.failed,
                    });
                }
                this.send(res, 200, result);
            });
        }
    }

    protected async handleStatus(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        const id = owner && this.requireId(req, res);
        if (owner && id) {
            await this.answer(res, async () => this.send(res, 200, await this.gateway.status(owner, id)));
        }
    }

    protected async handleConnect(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (owner && id) {
            await this.answer(res, async () => {
                const result = await this.gateway.connect(owner, id);
                this.auth.logSecurityEvent('user_mcp_connect', { userLogin: owner, serverId: id, outcome: result.kind, state: result.status.state });
                this.send(res, 200, result);
            });
        }
    }

    protected async handleDisconnect(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (owner && id) {
            const signOut = (req.body as { signOut?: unknown } | undefined)?.signOut === true;
            await this.answer(res, async () => {
                const status = await this.gateway.disconnect(owner, id, { signOut });
                this.auth.logSecurityEvent('user_mcp_disconnect', { userLogin: owner, serverId: id, signOut });
                this.send(res, 200, status);
            });
        }
    }

    protected async handleRemove(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (owner && id) {
            await this.answer(res, async () => {
                const removed = await this.gateway.remove(owner, id);
                if (removed) {
                    this.auth.logSecurityEvent('user_mcp_remove', { userLogin: owner, serverId: id });
                }
                this.send(res, removed ? 200 : 404, { removed });
            });
        }
    }

    /** Server-sent `status` events of the owner's servers (`QaapUserMcpStatusEvent`), with a heartbeat. */
    protected handleEvents(req: Request, res: Response): void {
        const owner = this.requireOwner(req, res, false);
        if (!owner) {
            return;
        }
        res.status(200).set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        res.write(': qaap-user-mcp stream\n\n');
        const normalized = owner.trim().toLowerCase();
        const subscription = this.gateway.onDidChangeStatus(change => {
            if (change.owner !== normalized) {
                return;
            }
            const event: QaapUserMcpStatusEvent = { id: change.id, status: change.status };
            res.write(`event: status\ndata: ${JSON.stringify(event)}\n\n`);
        });
        const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
        heartbeat.unref();
        req.on('close', () => {
            clearInterval(heartbeat);
            subscription.dispose();
        });
    }

    /** Runs `operation`, mapping the stable errors of the registry and the gateway to HTTP statuses. */
    protected async answer(res: Response, operation: () => Promise<void>): Promise<void> {
        try {
            await operation();
        } catch (error) {
            if (error instanceof QaapUserMcpRegistryError) {
                const status = error.code === 'not-found' ? 404 : error.code === 'invalid-owner' ? 401 : 400;
                res.status(status).json({ error: QaapUserMcpMessages.registry(error.code), code: `user-mcp-${error.code}` });
                return;
            }
            if (error instanceof QaapUserMcpGatewayError) {
                res.status(error.code === 'forbidden' ? 403 : 409).json({ error: QaapUserMcpMessages.gateway(error.code), code: `user-mcp-${error.code}` });
                return;
            }
            throw error;
        }
    }

    protected send(res: Response, status: number, body: unknown): void {
        res.set('Cache-Control', 'no-store').status(status).json(body);
    }

    protected requireId(req: Request, res: Response): string | undefined {
        const id = req.params.id;
        if (typeof id !== 'string' || !SERVER_ID_PATTERN.test(id)) {
            res.status(404).json({ error: QaapUserMcpMessages.unknownServer(), code: 'user-mcp-not-found' });
            return undefined;
        }
        return id;
    }

    /** The signed-in owner's login, or `undefined` after answering the request. Authentication comes before every other check. */
    protected requireOwner(req: Request, res: Response, mutation: boolean): string | undefined {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            res.status(401).json({ error: QaapUserMcpMessages.signIn(), code: 'user-mcp-unauthorized' });
            return undefined;
        }
        if (context.kind === 'authenticated' && context.apiTokenId) {
            res.status(403).json({ error: QaapUserMcpMessages.apiToken(), code: 'user-mcp-api-token' });
            return undefined;
        }
        if (mutation) {
            // `same-site` is refused too: sibling subdomains (previews of user apps) send the session cookie.
            const fetchSite = req.headers['sec-fetch-site'];
            if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                res.status(403).json({ error: QaapUserMcpMessages.crossSite(), code: 'user-mcp-cross-site' });
                return undefined;
            }
            if (req.method !== 'DELETE' && fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
                res.status(415).json({ error: QaapUserMcpMessages.jsonRequired(), code: 'user-mcp-json-required' });
                return undefined;
            }
        }
        return context.userLogin;
    }
}
