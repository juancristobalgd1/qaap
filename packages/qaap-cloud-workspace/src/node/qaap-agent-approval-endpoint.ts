// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Application, Request, Response, json } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import {
    QaapGithubAuthGuard,
    type QaapGithubAuthContext,
} from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QAAP_AGENT_APPROVAL_API_PATH } from '../common/qaap-agent-approval';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';

/** HTTP surface for granular VPS agent tool / permission approvals. */
@injectable()
export class QaapAgentApprovalEndpoint implements BackendApplicationContribution {

    @inject(QaapAgentApprovalStore)
    protected readonly store: QaapAgentApprovalStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.get(QAAP_AGENT_APPROVAL_API_PATH, QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleList(req, res)));
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/approve`, QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleApprove(req, res)));
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/approve-conversation`,
            QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleApproveConversation(req, res)));
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/reject`, QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleReject(req, res)));
        // Answers are short (labels plus at most a few thousand characters of free text).
        app.post(`${QAAP_AGENT_APPROVAL_API_PATH}/:id/answer`, json({ limit: '16kb' }),
            QaapAsyncRoute.wrap('qaap-agent-approval', (req, res) => this.handleAnswer(req, res)));
    }

    protected async handleAnswer(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        try {
            const answers = (req.body as { answers?: unknown } | undefined)?.answers;
            const result = await this.store.answer(ctx, req.params.id, Array.isArray(answers) ? answers : undefined);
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
            const result = await this.store.approve(ctx, req.params.id);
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
            const result = await this.store.approveConversation(ctx, req.params.id);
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
            const result = await this.store.reject(ctx, req.params.id);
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
