// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_AUTOMATIONS_API_PATH,
    QAAP_AGENT_AUTOMATIONS_MAX_ROUTINES_PER_OWNER,
    QAAP_AGENT_AUTOMATIONS_ROUTES,
    parseQaapAgentCreateScheduledTaskRequest,
    parseQaapAgentListScheduledTasksRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-automations-protocol';
import type { QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QaapHostedWorktreeRegistry } from '@theia/qaap-shared-core/lib/node/qaap-hosted-worktree-registry';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { resolveProjectFolderTrustRoot } from './qaap-project-folder-trust-store';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';
import { QaapToolGateTokenService, type QaapToolGateScopedGrant } from './qaap-tool-gate-token-service';
import { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';

const BODY_LIMIT = '64kb';

/**
 * HTTP side of the agent automations tools (`qaaq_create_scheduled_task`, `qaaq_list_scheduled_tasks`).
 *
 * Called by the per-task MCP shim (`resources/qaap-delegate-mcp.mjs`). The token in the delegation header must hold
 * the `automations` scope (granted only to attended human chat turns, never routines, children, or read-only turns).
 * Owner and workspace come strictly from the token grant, never from the request body.
 */
@injectable()
export class QaapAgentAutomationsEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapWorkHubRoutineStore)
    protected readonly store: QaapWorkHubRoutineStore;

    @inject(QaapHostedWorktreeRegistry) @optional()
    protected readonly hostedWorktrees: QaapHostedWorktreeRegistry | undefined;

    configure(app: Application): void {
        app.post(`${QAAP_AGENT_AUTOMATIONS_API_PATH}${QAAP_AGENT_AUTOMATIONS_ROUTES.create}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.handleCreate(req, res);
        });
        app.post(`${QAAP_AGENT_AUTOMATIONS_API_PATH}${QAAP_AGENT_AUTOMATIONS_ROUTES.list}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.handleList(req, res);
        });
    }

    protected handleCreate(req: Request, res: Response): void {
        const grant = this.authenticate(req, res);
        if (!grant) {
            return;
        }
        const parsed = parseQaapAgentCreateScheduledTaskRequest(req.body);
        if (!parsed.ok) {
            res.status(400).json({ code: 'invalid-request', error: parsed.error });
            return;
        }
        const cwd = this.resolveRoutineCwd(grant);
        if (!cwd) {
            res.status(400).json({ code: 'invalid-workspace', error: 'This session has no project workspace to attach a scheduled task to.' });
            return;
        }
        const owned = this.listOwnedRoutines(grant);
        if (owned.length >= QAAP_AGENT_AUTOMATIONS_MAX_ROUTINES_PER_OWNER) {
            res.status(429).json({
                code: 'limit-reached',
                error: `You already have ${QAAP_AGENT_AUTOMATIONS_MAX_ROUTINES_PER_OWNER} scheduled tasks. Delete one in Automations before creating another.`,
            });
            return;
        }
        const value = parsed.value;
        const routine = this.store.create({
            title: value.title,
            prompt: value.prompt,
            cwd,
            trigger: value.trigger,
            ...(value.cronExpression !== undefined ? { cronExpression: value.cronExpression } : {}),
            ...(value.timezone !== undefined ? { timezone: value.timezone } : {}),
            ...(value.intervalHours !== undefined ? { intervalHours: value.intervalHours } : {}),
            oneShot: value.oneShot,
            enabled: value.enabled,
            autoApprove: value.autoApprove,
        }, grant.owner);
        res.status(201).json(this.summarize(routine));
    }

    protected handleList(req: Request, res: Response): void {
        const grant = this.authenticate(req, res);
        if (!grant) {
            return;
        }
        const parsed = parseQaapAgentListScheduledTasksRequest(req.body);
        if (!parsed.ok) {
            res.status(400).json({ code: 'invalid-request', error: parsed.error });
            return;
        }
        res.json({
            routines: this.listOwnedRoutines(grant).map(routine => this.summarize(routine)),
        });
    }

    protected authenticate(req: Request, res: Response): QaapToolGateScopedGrant | undefined {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                res.status(403).json({ code: 'forbidden', error: 'Tenant backend is missing its owner login.' });
                return undefined;
            }
            ownerCheck = { expectedOwner: canonicalQaapTenantLogin(tenantLogin) };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'automations', ownerCheck);
        if (!result.ok) {
            if (result.reason === 'invalid') {
                res.status(401).json({ code: 'unauthorized', error: 'Invalid or expired task token.' });
            } else if (result.reason === 'scope') {
                res.status(403).json({ code: 'forbidden', error: 'This task is not allowed to manage scheduled tasks.' });
            } else {
                res.status(403).json({ code: 'forbidden', error: 'Token does not belong to this tenant.' });
            }
            return undefined;
        }
        return result.grant;
    }

    protected resolveRoutineCwd(grant: QaapToolGateScopedGrant): string | undefined {
        const workspace = grant.workspace?.trim();
        if (!workspace) {
            return undefined;
        }
        return resolveProjectFolderTrustRoot(this.hostedWorktrees, grant.owner, workspace) ?? workspace;
    }

    protected listOwnedRoutines(grant: QaapToolGateScopedGrant): QaapWorkHubRoutine[] {
        const owner = grant.owner?.trim().toLowerCase();
        return this.store.list().filter(routine => {
            if (!owner) {
                return !routine.ownerLogin;
            }
            return routine.ownerLogin?.trim().toLowerCase() === owner;
        });
    }

    protected summarize(routine: QaapWorkHubRoutine): Record<string, unknown> {
        return {
            id: routine.id,
            title: routine.title,
            prompt: routine.prompt,
            cwd: routine.cwd,
            trigger: routine.trigger,
            ...(routine.cronExpression ? { cronExpression: routine.cronExpression } : {}),
            ...(routine.timezone ? { timezone: routine.timezone } : {}),
            ...(routine.trigger === 'interval' ? { intervalHours: routine.intervalHours } : {}),
            ...(routine.oneShot ? { oneShot: true } : {}),
            enabled: routine.enabled,
            autoApprove: routine.autoApprove !== false,
            ...(routine.lastRunState ? { lastRunState: routine.lastRunState } : {}),
            ...(routine.lastRunAt ? { lastRunAt: routine.lastRunAt } : {}),
        };
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
