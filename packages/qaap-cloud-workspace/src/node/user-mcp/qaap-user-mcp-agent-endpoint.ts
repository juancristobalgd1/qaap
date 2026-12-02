// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_USER_MCP_API_PATH,
    QAAP_AGENT_USER_MCP_ERROR_STATUS,
    QAAP_AGENT_USER_MCP_ROUTES,
    QAAP_USER_MCP_EXPOSED_NAME_PATTERN,
    type QaapAgentUserMcpErrorCode,
    type QaapAgentUserMcpToolsResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../../common/qaap-agent-delegation-protocol';
import { QaapToolGateTokenService, type QaapToolGateScopedGrant } from '../qaap-tool-gate-token-service';
import { QaapUserMcpAgentError, QaapUserMcpAgentService, resolveQaapUserMcpAgentOwner } from './qaap-user-mcp-agent-service';

/** Arguments are bounded by the tool's own schema in practice; this only stops a flood. */
const BODY_LIMIT = '256kb';
const MAX_NAME_LENGTH = 64;

class QaapUserMcpAgentRequestError extends Error {
    constructor(readonly code: QaapAgentUserMcpErrorCode, message: string) {
        super(message);
        this.name = 'QaapUserMcpAgentRequestError';
    }
}

/**
 * HTTP side of the user MCP tools of a turn, called by the per-task `qaaq` MCP shim.
 *
 * Authentication is the per-task MCP token in the delegation header, which must hold the `mcp` scope; on a tenant
 * backend it must also belong to the tenant this backend serves (a token of another tenant is a 403, and a tenant
 * backend that does not know its tenant refuses everything). The task and the owner come from the token's grant;
 * the request never names an owner, a task or a server, only the exposed tool name of the turn's snapshot.
 *
 * - `GET  /qaap/api/agent-mcp/user/tools`: the turn's snapshot.
 * - `POST /qaap/api/agent-mcp/user/call`: one tool call, decided (approval, read-only, limits) and bounded by
 *   {@link QaapUserMcpAgentService}. When the shim hangs up (the harness cancelled), the call is aborted and any
 *   approval card still waiting for it is withdrawn.
 */
@injectable()
export class QaapUserMcpAgentEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapUserMcpAgentService)
    protected readonly service: QaapUserMcpAgentService;

    configure(app: Application): void {
        app.get(`${QAAP_AGENT_USER_MCP_API_PATH}${QAAP_AGENT_USER_MCP_ROUTES.tools}`, (req, res) => {
            this.guarded(res, () => this.handleTools(req, res));
        });
        const parseBody = json({ limit: BODY_LIMIT });
        app.post(
            `${QAAP_AGENT_USER_MCP_API_PATH}${QAAP_AGENT_USER_MCP_ROUTES.call}`,
            // A body that is too big or not JSON gets a plain 400 here: the default error page of Express carries a
            // stack trace outside production, and the shim relays what it reads to the agent.
            (req, res, next) => parseBody(req, res, error => error ? this.fail(res, 'invalid-request', 'The request body is not valid.') : next()),
            (req, res) => {
                this.guarded(res, () => this.handleCall(req, res));
            },
        );
    }

    protected handleTools(req: Request, res: Response): void {
        const grant = this.authorize(req);
        const response: QaapAgentUserMcpToolsResponse = { tools: this.service.listTools(grant.taskId, this.ownerOf(grant)) };
        this.send(res, 200, response);
    }

    protected async handleCall(req: Request, res: Response): Promise<void> {
        const grant = this.authorize(req);
        const body = req.body as { name?: unknown; arguments?: unknown } | undefined;
        const name = typeof body?.name === 'string' ? body.name : undefined;
        const args = body?.arguments === undefined ? {} : body.arguments;
        if (!name || name.length > MAX_NAME_LENGTH || !QAAP_USER_MCP_EXPOSED_NAME_PATTERN.test(name)) {
            throw new QaapUserMcpAgentRequestError('invalid-request', 'The tool name is not valid.');
        }
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
            throw new QaapUserMcpAgentRequestError('invalid-request', 'The arguments must be a JSON object.');
        }
        const abort = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded) {
                abort.abort();
            }
        });
        let result;
        try {
            result = await this.service.callTool(grant.taskId, this.ownerOf(grant), name, args as Record<string, unknown>, abort.signal);
        } catch (error) {
            if (abort.signal.aborted) {
                return; // The shim hung up: nobody reads an answer.
            }
            throw error;
        }
        if (!res.writableEnded && !res.destroyed) {
            this.send(res, 200, result);
        }
    }

    /** The grant of the shim's token. Throws {@link QaapUserMcpAgentRequestError} when refused. */
    protected authorize(req: Request): QaapToolGateScopedGrant {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                throw new QaapUserMcpAgentRequestError('forbidden', 'This tenant backend does not know its tenant, so it refuses user MCP requests.');
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'mcp', ownerCheck);
        if (!result.ok) {
            throw result.reason === 'invalid'
                ? new QaapUserMcpAgentRequestError('unauthorized', 'Invalid or expired token.')
                : new QaapUserMcpAgentRequestError('forbidden', result.reason === 'scope' ? 'This task has no user MCP tools.' : 'The token belongs to another tenant.');
        }
        if (result.grant.oneShot) {
            throw new QaapUserMcpAgentRequestError('forbidden', 'This task has no user MCP tools.');
        }
        return result.grant;
    }

    protected ownerOf(grant: QaapToolGateScopedGrant): string {
        const owner = resolveQaapUserMcpAgentOwner(grant.owner, this.env());
        if (!owner) {
            throw new QaapUserMcpAgentRequestError('forbidden', 'This request has no owner.');
        }
        return owner;
    }

    /** Runs `operation`, mapping the stable errors to HTTP statuses; anything else is a 500 without details. */
    protected guarded(res: Response, operation: () => void | Promise<void>): void {
        Promise.resolve().then(operation).catch(error => {
            if (res.headersSent) {
                return;
            }
            if (error instanceof QaapUserMcpAgentRequestError) {
                this.fail(res, error.code, error.message);
            } else if (error instanceof QaapUserMcpAgentError) {
                this.fail(res, error.code === 'forbidden' ? 'forbidden' : 'not-found', error.message);
            } else {
                console.warn('[qaap-user-mcp-agent] request failed:', error instanceof Error ? error.name : 'error');
                this.fail(res, 'internal', 'The user MCP request failed.');
            }
        });
    }

    protected fail(res: Response, code: QaapAgentUserMcpErrorCode, error: string): void {
        res.set('Cache-Control', 'no-store').status(QAAP_AGENT_USER_MCP_ERROR_STATUS[code]).json({ error, code });
    }

    protected send(res: Response, status: number, body: unknown): void {
        res.set('Cache-Control', 'no-store').status(status).json(body);
    }

    /** Process env; a seam for tests. */
    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
