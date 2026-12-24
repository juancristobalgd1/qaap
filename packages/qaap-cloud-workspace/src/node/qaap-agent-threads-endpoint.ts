// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { json } from 'body-parser';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    parseQaapAgentProjectListRequest,
    parseQaapAgentThreadListRequest,
    parseQaapAgentThreadReadRequest,
    parseQaapAgentThreadSendRequest,
    parseQaapAgentThreadStartRequest,
    QAAP_AGENT_THREADS_API_PATH,
    QAAP_AGENT_THREADS_ROUTES,
    type QaapAgentThreadsOperation,
    type QaapAgentThreadsParseResult,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { isQaapAgentDelegationEnabled, QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentThreadsError, QaapAgentThreadsService, type QaapAgentThreadsCaller, type QaapAgentThreadsErrorCode } from './qaap-agent-threads-service';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

const BODY_LIMIT = '256kb';

const ERROR_STATUS: Readonly<Record<QaapAgentThreadsErrorCode, number>> = {
    'forbidden': 403, 'refused': 403, 'not-found': 404, 'invalid-request': 400, 'needs-project': 400, 'limit-reached': 429, 'unsupported-agent': 422, 'internal': 500,
};

interface Route {
    readonly parse: (body: unknown) => QaapAgentThreadsParseResult<unknown>;
    readonly run: (caller: QaapAgentThreadsCaller, request: never, signal: AbortSignal) => unknown;
}

/** HTTP side of the threads tools, called by the per-task MCP shim. The token must hold the `threads` scope. */
@injectable()
export class QaapAgentThreadsEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentThreadsService)
    protected readonly threads: QaapAgentThreadsService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    configure(app: Application): void {
        const routes: Record<QaapAgentThreadsOperation, Route> = {
            projects: { parse: parseQaapAgentProjectListRequest, run: caller => this.threads.projects(caller) },
            start: { parse: parseQaapAgentThreadStartRequest, run: (caller, request, signal) => this.threads.start(caller, request, signal) },
            list: { parse: parseQaapAgentThreadListRequest, run: (caller, request, signal) => this.threads.list(caller, request, signal) },
            read: { parse: parseQaapAgentThreadReadRequest, run: (caller, request, signal) => this.threads.read(caller, request, signal) },
            send: { parse: parseQaapAgentThreadSendRequest, run: (caller, request, signal) => this.threads.send(caller, request, signal) },
        };
        for (const operation of Object.keys(routes) as QaapAgentThreadsOperation[]) {
            app.post(`${QAAP_AGENT_THREADS_API_PATH}${QAAP_AGENT_THREADS_ROUTES[operation]}`, json({ limit: BODY_LIMIT }), (req, res) => {
                void this.handle(req, res, routes[operation]);
            });
        }
    }

    protected async handle(req: Request, res: Response, route: Route): Promise<void> {
        if (!isQaapAgentDelegationEnabled(this.env())) {
            this.fail(res, 404, 'disabled', 'Threads are off on this server.');
            return;
        }
        const caller = this.authenticate(req, res);
        if (!caller) {
            return;
        }
        const parsed = route.parse(req.body);
        if (!parsed.ok) {
            this.fail(res, 400, 'invalid-request', parsed.error);
            return;
        }
        // An agent that went away takes its question to the user with it.
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        try {
            const result = await route.run(caller, parsed.value as never, abort.signal);
            if (!res.writableEnded && !abort.signal.aborted) {
                res.json(result);
            }
        } catch (error) {
            if (res.headersSent || abort.signal.aborted) {
                return;
            }
            if (error instanceof QaapAgentThreadsError) {
                this.fail(res, ERROR_STATUS[error.code], error.code, error.message);
                return;
            }
            console.warn('[qaap-agent-threads] request failed:', error instanceof Error ? error.message : String(error));
            this.fail(res, 500, 'internal', 'The request failed.');
        }
    }

    protected authenticate(req: Request, res: Response): QaapAgentThreadsCaller | undefined {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                this.fail(res, 403, 'forbidden', 'This backend does not know its user.');
                return undefined;
            }
            ownerCheck = { expectedOwner: canonicalQaapTenantLogin(tenantLogin) };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'threads', ownerCheck);
        if (!result.ok) {
            this.fail(res, result.reason === 'invalid' ? 401 : 403, result.reason === 'invalid' ? 'unauthorized' : 'forbidden',
                result.reason === 'invalid' ? 'Invalid or expired task token.' : 'This turn may not work with threads.');
            return undefined;
        }
        const turn = this.store.taskToConversation.get(result.grant.taskId);
        // Checked again here, not only when the token was made: the task must still be a writable turn a person started.
        const task = this.store.findTaskById(result.grant.taskId);
        if (!turn || result.grant.oneShot || task?.startedByPerson !== true || task.readOnlyWorkspace) {
            this.fail(res, 403, 'forbidden', 'This turn may not work with threads.');
            return undefined;
        }
        return { conversationId: turn.conversationId, ownerLogin: result.grant.owner, taskId: result.grant.taskId };
    }

    protected fail(res: Response, status: number, code: string, error: string): void {
        res.status(status).json({ error, code });
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
