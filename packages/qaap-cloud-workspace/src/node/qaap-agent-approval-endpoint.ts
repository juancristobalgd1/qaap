// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Application, NextFunction, Request, Response, json } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import {
    QaapGithubAuthGuard,
    type QaapGithubAuthContext,
} from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QAAP_AGENT_APPROVAL_API_PATH } from '../common/qaap-agent-approval';
import { QAAP_AGENT_SECRET_CANCEL_ROUTE, QAAP_AGENT_SECRET_SUBMIT_ROUTE, QAAP_SECRET_BODY_LIMIT } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';

const SECRET_FAILED_MESSAGE = 'The secret request failed.';
const SECRET_INVALID_MESSAGE = 'Invalid secret request.';
/** `/:id/secret` and `/:id/secret-cancel`, relative to the approval API path. */
const SECRET_ROUTE_PATH = new RegExp(`^/[^/]+(?:${QAAP_AGENT_SECRET_SUBMIT_ROUTE}|${QAAP_AGENT_SECRET_CANCEL_ROUTE})$`);

/** HTTP surface for granular VPS agent tool / permission approvals. */
@injectable()
export class QaapAgentApprovalEndpoint implements BackendApplicationContribution {

    @inject(QaapAgentApprovalStore)
    protected readonly store: QaapAgentApprovalStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    /** Kept from {@link configure} so {@link onStart} can mount the secret fallback after every other contribution. */
    protected app: Application | undefined;

    configure(app: Application): void {
        this.app = app;
        app.get(QAAP_AGENT_APPROVAL_API_PATH, QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleList(req, res)));
        // The submitted values are never logged: a body the parser refuses is answered by the silent handler (Express'
        // default one prints the error stack, which quotes the body), and the routes catch their own errors.
        const refuseMalformed = (_error: unknown, _req: Request, res: Response, _next: NextFunction): void => this.refuseMalformed(res);
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id${QAAP_AGENT_SECRET_SUBMIT_ROUTE}`, json({ limit: QAAP_SECRET_BODY_LIMIT }),
            (req: Request, res: Response) => {
                this.handleSecretSubmit(req, res).catch(() => this.internalSecretFailure(res));
            },
            refuseMalformed);
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id${QAAP_AGENT_SECRET_CANCEL_ROUTE}`, json({ limit: QAAP_SECRET_BODY_LIMIT }),
            (req: Request, res: Response) => {
                this.handleSecretCancel(req, res).catch(() => this.internalSecretFailure(res));
            },
            refuseMalformed);
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/approve`, QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleApprove(req, res)));
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/approve-conversation`,
            QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleApproveConversation(req, res)));
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/reject`, QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleReject(req, res)));
        // Answers are short (labels plus at most a few thousand characters of free text).
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/answer`, json({ limit: '16kb' }),
            QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleAnswer(req, res)));
    }

    /**
     * Runs after every `configure()`, so the fallback sits behind the global body parsers (see the secret endpoint).
     * Only the two secret routes are answered here, `/:id/secret` and `/:id/secret-cancel`; anything else goes on to
     * Express. Logs nothing.
     */
    onStart(): void {
        this.app?.use(QAAP_AGENT_APPROVAL_API_PATH, (error: unknown, req: Request, res: Response, next: NextFunction): void => {
            if (res.headersSent || !SECRET_ROUTE_PATH.test(req.path)) {
                next(error);
                return;
            }
            res.status(400).set('Cache-Control', 'no-store').json({ error: SECRET_INVALID_MESSAGE, code: 'invalid-request' });
        });
    }

    protected async handleSecretSubmit(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        if (this.refuseCrossSite(req, res)) {
            return;
        }
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const result = await this.store.submitSecret(ctx, req.params.id as string, req.body);
            res.status(result.ok ? 200 : result.expired ? 409 : 400).json(result);
        } catch {
            res.status(500).json({ ok: false, error: SECRET_FAILED_MESSAGE });
        }
    }

    protected async handleSecretCancel(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        if (this.refuseCrossSite(req, res)) {
            return;
        }
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const result = await this.store.cancelSecret(ctx, req.params.id as string);
            res.status(result.ok ? 200 : result.expired ? 409 : 400).json(result);
        } catch {
            res.status(500).json({ ok: false, error: SECRET_FAILED_MESSAGE });
        }
    }

    /**
     * Same guard as the other cookie-authenticated mutations (qaap-agent-task-endpoint.ts): browsers always send
     * Sec-Fetch-Site; a request without it must be JSON, which a cross-site form cannot send.
     */
    protected refuseCrossSite(req: Request, res: Response): boolean {
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            res.status(403).json({ ok: false, error: 'Cross-site request refused.' });
            return true;
        }
        if (fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
            res.status(415).json({ ok: false, error: 'Send the request as application/json.' });
            return true;
        }
        return false;
    }

    protected refuseMalformed(res: Response): void {
        if (!res.headersSent) {
            res.setHeader('Cache-Control', 'no-store');
            res.status(400).json({ ok: false, error: SECRET_INVALID_MESSAGE });
        }
    }

    /** A fixed answer only: the error itself may quote a request body, so it is neither logged nor sent. */
    protected internalSecretFailure(res: Response): void {
        if (!res.headersSent) {
            res.setHeader('Cache-Control', 'no-store');
            res.status(500).json({ ok: false, error: SECRET_FAILED_MESSAGE });
        }
    }

    protected async handleAnswer(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const answers = (req.body as { answers?: unknown } | undefined)?.answers;
            const result = await this.store.answer(ctx, req.params.id as string, Array.isArray(answers) ? answers : undefined);
            res.status(result.ok ? 200 : result.expired ? 409 : 400).json(result);
        } catch (error) {
            res.status(500).json({ ok: false, error: this.errorMessage(error) });
        }
    }

    protected async handleList(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
            if (cwd && !this.auth.ownsWorkspacePath(ctx, cwd)) {
                this.auth.denyForbidden(res, req, 'agent_conversation', { cwd });
                return;
            }
            const approvals = await this.store.list(ctx, cwd);
            res.json({ approvals });
        } catch (error) {
            res.status(500).json({ ok: false, error: this.errorMessage(error) });
        }
    }

    protected async handleApprove(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const result = await this.store.approve(ctx, req.params.id as string);
            res.status(result.ok ? 200 : 400).json(result);
        } catch (error) {
            res.status(500).json({ ok: false, error: this.errorMessage(error) });
        }
    }

    protected async handleApproveConversation(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const result = await this.store.approveConversation(ctx, req.params.id as string);
            res.status(result.ok ? 200 : 400).json(result);
        } catch (error) {
            res.status(500).json({ ok: false, error: this.errorMessage(error) });
        }
    }

    protected async handleReject(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const result = await this.store.reject(ctx, req.params.id as string);
            res.status(result.ok ? 200 : 400).json(result);
        } catch (error) {
            res.status(500).json({ ok: false, error: this.errorMessage(error) });
        }
    }

    protected requireAuth(req: Request, res: Response): QaapGithubAuthContext | undefined {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return undefined;
        }
        return ctx;
    }

    protected errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
