// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { nls } from '@theia/core/lib/common/nls';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_HANDOFF_FEEDBACK_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import {
    QAAP_FEEDBACK_API_PATH,
    QAAP_FEEDBACK_BODY_LIMIT,
    parseQaapFeedbackRequest,
    type QaapFeedbackEntry,
    type QaapFeedbackListResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { QaapCloudHandoffTransport, type QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import { QaapFeedbackRateLimitError } from './qaap-feedback-store';
import { QaapFeedbackService } from './qaap-feedback-service';

/** How long the desktop waits for the cloud to take a forwarded message. */
const FORWARD_TIMEOUT_MS = 20_000;

/**
 * In-app feedback.
 *
 * - Cloud / single backend: `POST` stores the message under the signed-in login; `GET` lists the inbox for operators
 *   only; `POST /:id/done` marks an entry done (operators only). Bearer tokens are refused: browser sessions only.
 * - Desktop app: the local backend stores nothing. It validates the message and forwards it to the cloud over the
 *   link (`QAAP_HANDOFF_FEEDBACK_PATH`), where the link's login becomes the author.
 * - Tenant backend: the routes are not registered (one inbox, in the control plane).
 */
@injectable()
export class QaapFeedbackEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapFeedbackService)
    protected readonly feedback: QaapFeedbackService;

    /** Only the desktop app has a cloud link; elsewhere the forward is never used. */
    @inject(QaapCloudHandoffTransport) @optional()
    protected readonly transport: QaapCloudHandoffTransport | undefined;

    configure(app: Application): void {
        if (isQaapTenantBackendMode()) {
            return;
        }
        const parseBody = json({ limit: QAAP_FEEDBACK_BODY_LIMIT });
        app.get(QAAP_FEEDBACK_API_PATH, QaapAsyncRoute.wrap('qaap-feedback', (req, res) => this.handleList(req, res)));
        app.post(QAAP_FEEDBACK_API_PATH, parseBody, QaapAsyncRoute.wrap('qaap-feedback', (req, res) => this.handleCreate(req, res)));
        app.post(`${QAAP_FEEDBACK_API_PATH}/:id/done`, parseBody, QaapAsyncRoute.wrap('qaap-feedback', (req, res) => this.handleDone(req, res)));
    }

    protected async handleList(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const login = this.sessionLogin(req);
        if (this.isDesktopApp() || !this.feedback.isOperator(login)) {
            res.json({ operator: false } satisfies QaapFeedbackListResponse);
            return;
        }
        res.json({ operator: true, entries: this.feedback.list() } satisfies QaapFeedbackListResponse);
    }

    protected async handleCreate(req: Request, res: Response): Promise<void> {
        if (this.refuseBrowserWrite(req, res)) {
            return;
        }
        if (this.isDesktopApp()) {
            await this.forwardToCloud(req, res);
            return;
        }
        const login = this.sessionLogin(req);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const parsed = parseQaapFeedbackRequest(req.body);
        if (!parsed.ok) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        try {
            res.status(201).json(this.feedback.submit(login, 'web', parsed.value));
        } catch (error) {
            if (error instanceof QaapFeedbackRateLimitError) {
                res.status(429).json({ error: 'rate_limited', message: error.message });
                return;
            }
            throw error;
        }
    }

    protected async handleDone(req: Request, res: Response): Promise<void> {
        if (this.isDesktopApp()) {
            res.status(404).json({ error: 'not_found' });
            return;
        }
        if (this.refuseBrowserWrite(req, res)) {
            return;
        }
        const login = this.sessionLogin(req);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (!this.feedback.isOperator(login)) {
            res.status(403).json({ error: 'Only operators can change the inbox.' });
            return;
        }
        const done = (req.body as { done?: unknown } | undefined)?.done;
        if (typeof done !== 'boolean') {
            res.status(400).json({ error: '"done" must be true or false.' });
            return;
        }
        const entry = this.feedback.setDone(String(req.params.id), done);
        if (!entry) {
            res.status(404).json({ error: 'not_found' });
            return;
        }
        res.json(entry);
    }

    /**
     * The desktop's half: the message is already validated here and the cloud checks it again. A link that is gone, or
     * a cloud that refuses the link, is `not_linked` (409); a rate limit passes through (429); anything else is 502.
     */
    protected async forwardToCloud(req: Request, res: Response): Promise<void> {
        const parsed = parseQaapFeedbackRequest(req.body);
        if (!parsed.ok) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        if (!this.transport) {
            res.status(409).json({ error: 'not_linked', message: this.notLinkedMessage() });
            return;
        }
        let response: QaapCloudHandoffTransportResponse;
        try {
            response = await this.transport.send({
                method: 'POST',
                path: QAAP_HANDOFF_FEEDBACK_PATH,
                contentType: 'application/json',
                body: Buffer.from(JSON.stringify(parsed.value), 'utf8'),
                timeoutMs: FORWARD_TIMEOUT_MS,
            });
        } catch (error) {
            if (error instanceof QaapHandoffError && error.code === 'not_linked') {
                res.status(409).json({ error: 'not_linked', message: this.notLinkedMessage() });
                return;
            }
            res.status(502).json({ error: 'cloud_unreachable', message: this.unreachableMessage() });
            return;
        }
        const answer = this.readAnswer(response);
        if (response.status === 401 || answer.error === 'not_linked') {
            res.status(409).json({ error: 'not_linked', message: this.notLinkedMessage() });
            return;
        }
        if (response.status === 429) {
            res.status(429).json({ error: 'rate_limited', message: answer.message ?? nls.localize('theia/qaap/feedback/rateLimitedGeneric', 'You are sending messages too fast. Try again later.') });
            return;
        }
        if (response.status >= 200 && response.status < 300) {
            res.status(response.status).json(answer);
            return;
        }
        res.status(502).json({ error: 'cloud_rejected', message: this.unreachableMessage() });
    }

    /** Bearer tokens never send feedback, and a cross-site browser request is refused. Returns true when it answered. */
    protected refuseBrowserWrite(req: Request, res: Response): boolean {
        if (this.auth.hasAnyBearerToken(req)) {
            res.status(403).json({ error: 'Only your signed-in browser can send feedback.' });
            return true;
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            res.status(403).json({ error: 'Cross-site request refused.' });
            return true;
        }
        return false;
    }

    protected sessionLogin(req: Request): string | undefined {
        const ctx = this.auth.authenticate(req);
        return ctx.kind === 'unauthorized' ? undefined : ctx.userLogin;
    }

    /** The desktop runtime keeps nothing: it is the client of the cloud inbox. */
    protected isDesktopApp(env: NodeJS.ProcessEnv = process.env): boolean {
        return isQaapDesktopRuntime(env) && !isQaapTenantBackendMode(env);
    }

    protected readAnswer(response: QaapCloudHandoffTransportResponse): Partial<QaapFeedbackEntry> & { error?: string; message?: string } {
        try {
            return JSON.parse(response.body.toString('utf8')) as Partial<QaapFeedbackEntry> & { error?: string; message?: string };
        } catch {
            return {};
        }
    }

    protected notLinkedMessage(): string {
        return nls.localize('theia/qaap/feedback/notLinked', 'Connect this app to your Qaaq account to send feedback.');
    }

    protected unreachableMessage(): string {
        return nls.localize('theia/qaap/feedback/unreachable', 'Could not reach Qaaq cloud to send feedback. Your text is still here; try again.');
    }
}
