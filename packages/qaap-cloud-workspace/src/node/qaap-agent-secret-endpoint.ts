// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_SECRET_API_PATH,
    QAAP_AGENT_SECRET_ROUTES,
    QAAP_SECRET_BODY_LIMIT,
    QAAP_SECRET_ERROR_MESSAGES,
    QAAP_SECRET_ERROR_STATUS,
    QAAP_SECRET_USAGE_HINT,
    type QaapSecretErrorCode,
    parseQaapSecretRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentSecretService, type QaapSecretRequestCaller } from './qaap-agent-secret-service';
import { QaapToolGateTokenService, type QaapToolGateTokenScope } from './qaap-tool-gate-token-service';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';

type AuthResult = { readonly ok: true; readonly caller: QaapSecretRequestCaller; readonly readOnly: boolean; readonly child: boolean } | { readonly ok: false; readonly code: QaapSecretErrorCode };

/**
 * HTTP side of the private secret requests (`request_secret` and `qaaq-secret`), under
 * {@link QAAP_AGENT_SECRET_API_PATH}. Called by the per-task MCP shim (`request`) and by the `qaaq-secret` CLI
 * (`consume`). Each route takes its own per-task token scope; owner and task come only from that token.
 *
 * Nothing on this surface logs bodies, values or error details: failures answer a fixed message from
 * {@link QAAP_SECRET_ERROR_MESSAGES}. Every answer is `Cache-Control: no-store`.
 */
@injectable()
export class QaapAgentSecretEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapAgentSecretService)
    protected readonly secrets: QaapAgentSecretService;

    /** Kept from {@link configure} so {@link onStart} can mount the app-wide fallback after every other contribution. */
    protected app: Application | undefined;

    configure(app: Application): void {
        this.app = app;
        // A body the parser refuses is answered by the silent handler below; Express' default handler prints the
        // error stack, which quotes the body (that is, possibly a secret value).
        const refuseMalformed = (_error: unknown, _req: Request, res: Response, _next: NextFunction): void => this.refuseMalformed(res);
        app.post(`${QAAP_AGENT_SECRET_API_PATH}${QAAP_AGENT_SECRET_ROUTES.request}`, json({ limit: QAAP_SECRET_BODY_LIMIT }),
            (req: Request, res: Response) => {
                this.handleRequest(req, res).catch(() => this.internal(res));
            },
            refuseMalformed);
        app.post(`${QAAP_AGENT_SECRET_API_PATH}${QAAP_AGENT_SECRET_ROUTES.consume}`, json({ limit: QAAP_SECRET_BODY_LIMIT }),
            (req: Request, res: Response) => {
                this.handleConsume(req, res).catch(() => this.internal(res));
            },
            refuseMalformed);
    }

    /**
     * Runs after every `configure()`, so this fallback sits behind the global body parsers other contributions register:
     * in Express 4 an error from an earlier middleware skips the route-level handlers above and reaches Express' default
     * handler, which prints the stack (and so the body). Logs nothing.
     */
    onStart(): void {
        this.app?.use(QAAP_AGENT_SECRET_API_PATH, (error: unknown, _req: Request, res: Response, next: NextFunction): void => {
            if (res.headersSent) {
                next(error);
                return;
            }
            res.status(400).set('Cache-Control', 'no-store').json({ error: QAAP_SECRET_ERROR_MESSAGES['invalid-request'], code: 'invalid-request' });
        });
    }

    protected async handleRequest(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const auth = this.authenticate(req, 'secret');
        if (!auth.ok) {
            this.fail(res, auth.code);
            return;
        }
        if (auth.readOnly || auth.child) {
            this.fail(res, 'forbidden');
            return;
        }
        // No consume token means the qaaq-secret CLI was not staged for this task: the refs could never be used.
        if (!this.tokens.hasAgentSecretConsume(auth.caller.taskId)) {
            this.fail(res, 'forbidden');
            return;
        }
        const parsed = parseQaapSecretRequest(req.body);
        if (!parsed.ok) {
            // The parser's message names the field, never a value.
            res.status(400).json({ error: parsed.error, code: 'invalid-request' });
            return;
        }
        // A wait blocks; when the shim gives up (client cancelled, harness gone) stop waiting at once.
        const abort = new AbortController();
        res.on('close', () => {
            if (!res.writableFinished) {
                abort.abort();
            }
        });
        const outcome = await this.secrets.request(auth.caller, parsed.value, abort.signal);
        if (!outcome.ok) {
            this.fail(res, outcome.code);
            return;
        }
        if (res.writableEnded || res.headersSent || res.destroyed) {
            // The values were stored but nobody can take the refs: wipe them rather than wait for the TTL.
            this.secrets.discard(Object.values(outcome.refs));
            return;
        }
        if (parsed.value.single) {
            res.json({ status: 'provided', secretRef: outcome.refs.value, usage: QAAP_SECRET_USAGE_HINT });
            return;
        }
        res.json({ status: 'provided', secretRefs: outcome.refs, usage: QAAP_SECRET_USAGE_HINT });
    }

    protected async handleConsume(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const auth = this.authenticate(req, 'secret-consume');
        if (!auth.ok) {
            this.fail(res, auth.code);
            return;
        }
        const body = (req.body ?? {}) as { refs?: unknown };
        const result = this.secrets.consume(auth.caller.taskId, auth.caller.ownerLogin, body.refs);
        if (!result.ok) {
            this.fail(res, result.code === 'invalid-request' ? 'invalid-request' : 'used-or-expired');
            return;
        }
        res.json({ values: result.values });
    }

    /**
     * Resolves the presented token for `scope` to its task. Refuses other tenants' tokens, one-shot grants and tasks
     * that are no longer attached to a conversation turn.
     */
    protected authenticate(req: Request, scope: QaapToolGateTokenScope): AuthResult {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                return { ok: false, code: 'forbidden' };
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), scope, ownerCheck);
        if (!result.ok) {
            return { ok: false, code: result.reason === 'invalid' ? 'unauthorized' : 'forbidden' };
        }
        const owner = result.grant.owner || (ownerCheck ? undefined : canonicalQaapTenantLogin(''));
        if (result.grant.oneShot || !owner) {
            return { ok: false, code: 'forbidden' };
        }
        const turn = this.store.taskToConversation.get(result.grant.taskId);
        const task = this.store.findTaskById(result.grant.taskId);
        if (!turn || !task) {
            return { ok: false, code: 'forbidden' };
        }
        return {
            ok: true,
            caller: { taskId: result.grant.taskId, ownerLogin: owner, conversationId: turn.conversationId },
            readOnly: task.readOnlyWorkspace === true,
            child: task.delegationRole === 'child',
        };
    }

    protected fail(res: Response, code: QaapSecretErrorCode): void {
        if (!res.headersSent) {
            res.status(QAAP_SECRET_ERROR_STATUS[code]).json({ error: QAAP_SECRET_ERROR_MESSAGES[code], code });
        }
    }

    protected refuseMalformed(res: Response): void {
        if (!res.headersSent) {
            res.setHeader('Cache-Control', 'no-store');
            res.status(400).json({ error: QAAP_SECRET_ERROR_MESSAGES['invalid-request'], code: 'invalid-request' });
        }
    }

    protected internal(res: Response): void {
        // A fixed string only: the error itself may quote a request body.
        console.warn('[qaap-agent-secret] request failed.');
        this.fail(res, 'internal');
    }

    /** Process env; a seam for tests. */
    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
