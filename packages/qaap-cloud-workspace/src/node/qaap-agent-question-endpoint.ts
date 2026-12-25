// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_QUESTION_API_PATH,
    QAAP_AGENT_QUESTION_BODY_LIMIT,
    QAAP_AGENT_QUESTION_ROUTES,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-question-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import {
    QAAP_AGENT_QUESTION_TTL_MS,
    QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE,
} from '../common/qaap-agent-question';
import { isQaapSecretPersonTurn } from '../common/qaap-agent-secret-attendance';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

type QuestionAuthResult =
    | { readonly ok: true; readonly taskId: string }
    | { readonly ok: false; readonly status: 401 | 403; readonly code: 'unauthorized' | 'forbidden'; readonly error: string };

/**
 * HTTP side of interactive multiple-choice questions (`ask_user_question`) for MCP-capable harnesses, under
 * {@link QAAP_AGENT_QUESTION_API_PATH}. Called by `resources/qaap-delegate-mcp.mjs` with the per-task delegation token
 * (scope `question`); task id and ownership come strictly from that token.
 *
 * Parks the question in {@link QaapToolGateAskBroker} so Work Hub (desktop & mobile), push notifications and remote
 * live sync present the exact same card and answer validation as Claude Code's native stdio `AskUserQuestion`.
 */
@injectable()
export class QaapAgentQuestionEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapToolGateAskBroker)
    protected readonly asks: QaapToolGateAskBroker;

    configure(app: Application): void {
        app.post(
            `${QAAP_AGENT_QUESTION_API_PATH}${QAAP_AGENT_QUESTION_ROUTES.ask}`,
            json({ limit: QAAP_AGENT_QUESTION_BODY_LIMIT }),
            (req: Request, res: Response) => {
                this.handleAsk(req, res).catch(() => {
                    if (!res.headersSent) {
                        res.status(500).set('Cache-Control', 'no-store').json({
                            error: 'Internal error while waiting for the user response.',
                            code: 'internal',
                        });
                    }
                });
            },
        );
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }

    protected ttlMs(): number {
        return QAAP_AGENT_QUESTION_TTL_MS;
    }

    protected authenticate(req: Request): QuestionAuthResult {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                return { ok: false, status: 403, code: 'forbidden', error: QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE };
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'question', ownerCheck);
        if (!result.ok) {
            return result.reason === 'invalid'
                ? { ok: false, status: 401, code: 'unauthorized', error: 'Missing or invalid question token.' }
                : { ok: false, status: 403, code: 'forbidden', error: QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE };
        }
        if (result.grant.oneShot) {
            return { ok: false, status: 403, code: 'forbidden', error: QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE };
        }
        const turn = this.store.taskToConversation.get(result.grant.taskId);
        const task = this.store.findTaskById(result.grant.taskId);
        if (!turn || !task || task.state !== 'running' || !isQaapSecretPersonTurn(task)) {
            return { ok: false, status: 403, code: 'forbidden', error: QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE };
        }
        return { ok: true, taskId: result.grant.taskId };
    }

    protected async handleAsk(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const auth = this.authenticate(req);
        if (!auth.ok) {
            res.status(auth.status).json({ error: auth.error, code: auth.code });
            return;
        }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? req.body as Record<string, unknown>
            : undefined;
        const abort = new AbortController();
        res.on('close', () => {
            if (!res.writableFinished) {
                abort.abort();
            }
        });
        const outcome = await this.asks.askQuestion(auth.taskId, body, this.ttlMs(), abort.signal);
        if (res.writableEnded || res.headersSent || res.destroyed) {
            return;
        }
        if (outcome.ok) {
            res.json({ ok: true, answers: outcome.answers });
            return;
        }
        if (outcome.reason === 'invalid') {
            res.status(400).json({ error: outcome.message, code: 'invalid-request' });
            return;
        }
        if (outcome.reason === 'already-pending') {
            res.status(409).json({ error: outcome.message, code: 'already-pending' });
            return;
        }
        if (outcome.reason === 'limit-reached') {
            res.status(429).json({ error: outcome.message, code: 'limit-reached' });
            return;
        }
        res.json({
            ok: false,
            ...(outcome.reason === 'dismissed' ? { dismissed: true } : {}),
            ...(outcome.reason === 'ttl' ? { timedOut: true } : {}),
            ...(outcome.reason === 'cancelled' ? { cancelled: true } : {}),
            message: outcome.message,
        });
    }
}
