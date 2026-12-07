// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_TERMINAL_API_PATH,
    QAAP_AGENT_TERMINAL_ERROR_STATUS,
    QAAP_AGENT_TERMINAL_READ_OPERATIONS,
    QAAP_AGENT_TERMINAL_ROUTES,
    QaapAgentTerminalError,
    parseQaapTerminalCloseRequest,
    parseQaapTerminalCreateRequest,
    parseQaapTerminalListRequest,
    parseQaapTerminalReadRequest,
    parseQaapTerminalWriteRequest,
    type QaapAgentTerminalErrorCode,
    type QaapAgentTerminalOperation,
    type QaapTerminalParseResult,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTerminalService, type QaapAgentTerminalCaller } from './qaap-agent-terminal-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';

const BODY_LIMIT = '64kb';

const PARSERS: Readonly<Record<QaapAgentTerminalOperation, (body: unknown) => QaapTerminalParseResult<unknown>>> = {
    list: parseQaapTerminalListRequest,
    create: parseQaapTerminalCreateRequest,
    write: parseQaapTerminalWriteRequest,
    read: parseQaapTerminalReadRequest,
    close: parseQaapTerminalCloseRequest,
};

/**
 * HTTP side of the agent integrated-terminal tools (`POST /qaap/api/agent-terminal/<op>`).
 *
 * Called by the per-task MCP shim. The per-task token must hold the `terminal` scope; on a tenant backend
 * it must match `QAAP_TENANT_LOGIN`. Owner and workspace cwd come strictly from the token's task.
 */
@injectable()
export class QaapAgentTerminalEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapAgentTerminalService)
    protected readonly terminals: QaapAgentTerminalService;

    configure(app: Application): void {
        for (const operation of Object.keys(QAAP_AGENT_TERMINAL_ROUTES) as QaapAgentTerminalOperation[]) {
            const route = QAAP_AGENT_TERMINAL_ROUTES[operation];
            app.post(`${QAAP_AGENT_TERMINAL_API_PATH}${route}`, json({ limit: BODY_LIMIT }), (req, res) => {
                void this.handle(req, res, operation).catch(error => this.internal(res, error));
            });
        }
    }

    protected async handle(req: Request, res: Response, operation: QaapAgentTerminalOperation): Promise<void> {
        try {
            const caller = this.authenticate(req);
            const parsed = PARSERS[operation](req.body);
            if (!parsed.ok) {
                this.fail(res, 'invalid-request', parsed.error);
                return;
            }
            if (!caller.canControl && !QAAP_AGENT_TERMINAL_READ_OPERATIONS.has(operation)) {
                this.fail(res, 'read-only', caller.controlRefusal ?? 'This turn may only read integrated terminals.');
                return;
            }
            const value = parsed.value as never;
            const result = operation === 'list' ? await this.terminals.list(caller)
                : operation === 'create' ? await this.terminals.create(caller, value)
                    : operation === 'write' ? await this.terminals.write(caller, value)
                        : operation === 'read' ? this.terminals.read(caller, value)
                            : await this.terminals.close(caller, value);
            if (!res.headersSent) {
                res.json(result);
            }
        } catch (error) {
            if (error instanceof QaapAgentTerminalError) {
                this.fail(res, error.code, error.message);
                return;
            }
            throw error;
        }
    }

    protected authenticate(req: Request): QaapAgentTerminalCaller {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                throw new QaapAgentTerminalError('forbidden', 'This tenant backend does not know its tenant, so it refuses terminal requests.');
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'terminal', ownerCheck);
        if (!result.ok) {
            throw result.reason === 'invalid'
                ? new QaapAgentTerminalError('unauthorized', 'Invalid or expired terminal token.')
                : new QaapAgentTerminalError('forbidden', result.reason === 'scope'
                    ? 'This task has no integrated terminal tools.'
                    : 'The terminal token belongs to another tenant.');
        }
        const owner = result.grant.owner || (ownerCheck ? undefined : canonicalQaapTenantLogin(''));
        if (result.grant.oneShot || !owner) {
            throw new QaapAgentTerminalError('forbidden', 'This task has no integrated terminal tools.');
        }
        const turn = this.store.taskToConversation.get(result.grant.taskId);
        const task = this.store.findTaskById(result.grant.taskId);
        if (!turn || !task) {
            throw new QaapAgentTerminalError('forbidden', 'The terminal token is not attached to a conversation turn.');
        }
        const readOnly = task.readOnlyWorkspace === true;
        return {
            ownerLogin: owner,
            cwd: task.cwd,
            conversationId: turn.conversationId,
            canControl: !readOnly,
            ...(readOnly ? { controlRefusal: 'This is a read-only (plan) turn: it may only list or read integrated terminals.' } : {}),
        };
    }

    protected fail(res: Response, code: QaapAgentTerminalErrorCode, error: string): void {
        if (!res.headersSent) {
            res.status(QAAP_AGENT_TERMINAL_ERROR_STATUS[code]).json({ error, code });
        }
    }

    protected internal(res: Response, error: unknown): void {
        console.warn('[qaap-agent-terminal] request failed:', error instanceof Error ? error.message : String(error));
        this.fail(res, 'internal', 'The integrated terminal request failed.');
    }

    /** Process env; a seam for tests. */
    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
