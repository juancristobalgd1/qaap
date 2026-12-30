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
    QAAP_AGENT_BG_API_PATH,
    QAAP_AGENT_BG_DEFAULT_LOG_LINES,
    QAAP_AGENT_BG_ROUTES,
    QAAP_AGENT_BG_TOKEN_HEADER,
    isQaapAgentBgCliEnabled,
    isQaapAgentBgJobId,
    parseQaapAgentBgRunRequest,
} from '../common/qaap-agent-bg-protocol';
import {
    QaapAgentBackgroundJobError,
    QaapAgentBackgroundJobService,
    type QaapAgentBackgroundJobCaller,
} from './qaap-agent-background-job-service';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import type { QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { sendJsonMaybeCompressed } from '@theia/qaap-shared-core/lib/node/qaap-http-json-response';

const BODY_LIMIT = '32kb';

/**
 * Sealed backend endpoint for the `qaaq-bg` agent CLI (`POST /qaap/api/agent-bg/{run,status,logs,stop}`).
 *
 * - Agents present a per-task `bg`-scoped token (0600 file). The task, its owner, cwd and conversation are
 *   derived from that token and backend state, never from the request body.
 * - Every route acts on the caller's own conversation only: a job id of another conversation is "not found".
 * - Read-only (`plan`) turns and one-shot calls are refused.
 */
@injectable()
export class QaapAgentBgEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapAgentBackgroundJobService)
    protected readonly jobs: QaapAgentBackgroundJobService;

    configure(app: Application): void {
        const middleware = json({ limit: BODY_LIMIT });
        app.post(`${QAAP_AGENT_BG_API_PATH}${QAAP_AGENT_BG_ROUTES.run}`, middleware, (req, res) => {
            Promise.resolve().then(() => this.handleRun(req, res)).catch(error => this.sendError(res, error));
        });
        app.post(`${QAAP_AGENT_BG_API_PATH}${QAAP_AGENT_BG_ROUTES.status}`, middleware, (req, res) => {
            Promise.resolve().then(() => this.handleStatus(req, res)).catch(error => this.sendError(res, error));
        });
        app.post(`${QAAP_AGENT_BG_API_PATH}${QAAP_AGENT_BG_ROUTES.logs}`, middleware, (req, res) => {
            Promise.resolve().then(() => this.handleLogs(req, res)).catch(error => this.sendError(res, error));
        });
        app.post(`${QAAP_AGENT_BG_API_PATH}${QAAP_AGENT_BG_ROUTES.stop}`, middleware, (req, res) => {
            Promise.resolve().then(() => this.handleStop(req, res)).catch(error => this.sendError(res, error));
        });
    }

    protected async handleRun(req: Request, res: Response): Promise<void> {
        const caller = this.requireAuth(req, true);
        const parsed = parseQaapAgentBgRunRequest(req.body);
        if (!parsed.ok) {
            throw new QaapAgentBackgroundJobError(400, parsed.message);
        }
        // `kind` is validated by parseQaapAgentBgRunRequest (400 for anything but 'job' | 'watch' | absent).
        const job = await this.jobs.start(caller, parsed.value.command, parsed.value.kind);
        res.json({ ok: true, job: this.forAgent(job) });
    }

    protected handleStatus(req: Request, res: Response): void {
        const caller = this.requireAuth(req, false);
        const id = (req.body as Record<string, unknown> | undefined)?.id;
        if (id !== undefined) {
            const job = isQaapAgentBgJobId(id) ? this.jobs.find(caller.conversationId, id) : undefined;
            if (!job) {
                throw new QaapAgentBackgroundJobError(404, `No background job ${String(id)} in this conversation.`);
            }
            this.jobs.markObserved(caller.conversationId, [job.id]);
            res.json({ job: this.forAgent(job) });
            return;
        }
        this.jobs.markObserved(caller.conversationId);
        res.json({ jobs: this.jobs.list(caller.conversationId).map(job => this.forAgent(job)) });
    }

    protected handleLogs(req: Request, res: Response): void {
        const caller = this.requireAuth(req, false);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const id = this.requireJobId(body.id);
        const tail = typeof body.tail === 'number' && Number.isInteger(body.tail) && body.tail > 0 ? body.tail : QAAP_AGENT_BG_DEFAULT_LOG_LINES;
        const log = this.jobs.readLog(caller.conversationId, id, tail);
        this.jobs.markObserved(caller.conversationId, [id]);
        const job = this.jobs.find(caller.conversationId, id);
        sendJsonMaybeCompressed(req, res, { id, state: job?.state, log });
    }

    protected handleStop(req: Request, res: Response): void {
        const caller = this.requireAuth(req, true);
        const id = this.requireJobId((req.body as Record<string, unknown> | undefined)?.id);
        const job = this.jobs.stop(caller.conversationId, id, 'agent');
        res.json({ ok: true, job: this.forAgent(job) });
    }

    /**
     * The job as the agent sees it: without its log path and report flag. The log lives outside the task worktree,
     * where the worktree guard (rightly) refuses reads; the agent reads it with `qaaq-bg logs <id>` instead.
     */
    protected forAgent(job: QaapAgentBackgroundJob): Omit<QaapAgentBackgroundJob, 'logPath' | 'reportPending'> {
        const { logPath: _logPath, reportPending: _reportPending, ...rest } = job;
        return rest;
    }

    protected requireJobId(value: unknown): string {
        if (!isQaapAgentBgJobId(value)) {
            throw new QaapAgentBackgroundJobError(400, 'A job id such as bg-1 is required.');
        }
        return value;
    }

    /**
     * Resolves the caller from its `bg` token. `mutating` routes (run, stop) refuse read-only (plan) turns;
     * status and logs are reads. Either way the caller must be a signed-in user task attached to a conversation.
     */
    protected requireAuth(req: Request, mutating: boolean): QaapAgentBackgroundJobCaller {
        const env = this.env();
        if (!isQaapAgentBgCliEnabled(env)) {
            throw new QaapAgentBackgroundJobError(404, 'Agent background jobs are disabled on this server.');
        }
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                throw new QaapAgentBackgroundJobError(403, 'This tenant backend does not know its tenant.');
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const auth = this.tokens.authorize(req.header(QAAP_AGENT_BG_TOKEN_HEADER), 'bg', ownerCheck);
        if (!auth.ok) {
            throw auth.reason === 'invalid'
                ? new QaapAgentBackgroundJobError(401, 'Invalid or expired agent background-job token.')
                : new QaapAgentBackgroundJobError(403, auth.reason === 'scope' ? 'This task may not run background jobs.' : 'Token belongs to another tenant.');
        }
        if (auth.grant.oneShot) {
            throw new QaapAgentBackgroundJobError(403, 'Background jobs require an agent task.');
        }
        const task = this.store.findTaskById(auth.grant.taskId);
        if (!task) {
            throw new QaapAgentBackgroundJobError(403, 'Background-job token is not attached to an active task.');
        }
        if (mutating && task.readOnlyWorkspace === true) {
            throw new QaapAgentBackgroundJobError(403, 'Read-only (plan) turns cannot run or stop background jobs.');
        }
        const turn = this.store.taskToConversation.get(auth.grant.taskId);
        if (!turn?.conversationId) {
            throw new QaapAgentBackgroundJobError(403, 'Background jobs are only available to conversation turns.');
        }
        return { conversationId: turn.conversationId, taskId: auth.grant.taskId, cwd: task.cwd };
    }

    protected sendError(res: Response, error: unknown): void {
        if (res.headersSent) {
            return;
        }
        if (error instanceof QaapAgentBackgroundJobError) {
            res.status(error.status).json({ error: error.message });
            return;
        }
        res.status(500).json({ error: error instanceof Error ? error.message : 'Background job operation failed.' });
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
