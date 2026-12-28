// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json, raw } from 'body-parser';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_OFFICE_API_PATH,
    QAAP_AGENT_OFFICE_COMMAND_TIMEOUT_MS,
    QAAP_AGENT_OFFICE_ERROR_STATUS,
    QAAP_AGENT_OFFICE_FILE_PATH,
    QAAP_AGENT_OFFICE_MIME_TYPES,
    QAAP_AGENT_OFFICE_MAX_BYTES,
    QAAP_AGENT_OFFICE_NOT_OPEN_MESSAGE,
    QAAP_AGENT_OFFICE_PARSERS,
    QAAP_AGENT_OFFICE_READ_OPERATIONS,
    QAAP_AGENT_OFFICE_ROUTES,
    QaapAgentOfficeError,
    capQaapAgentOfficeFields,
    parseQaapOfficeResult,
    type QaapAgentOfficeErrorCode,
    type QaapAgentOfficeOperation,
    type QaapAgentOfficeOpenRequest,
    qaapAgentOfficeAction,
    isQaapAgentOfficeToolsEnabled,
    isSpreadsheetMutation,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { type QaapGithubAuthContext, QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentPreviewLiveBroker, type QaapAgentPreviewLiveCommandOutcome } from './qaap-agent-preview-live-broker';
import { listProjectFiles, officeRevision, QAAP_PROJECT_TABLE, readProjectTable, resolveQaapAgentOfficeFile, saveOfficeWorkbook } from './qaap-agent-office-file';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';

const BODY_LIMIT = '64kb';
const MAX_CONVERSATION_ID_LENGTH = 200;

/** Who calls an office tool, from the token's task. `cwd` is the root every file path is resolved against. */
export interface QaapAgentOfficeCaller {
    readonly ownerLogin: string;
    /** Conversation whose Office viewer is addressed (a delegated child addresses its parent's). */
    readonly conversationId: string;
    readonly cwd: string;
    /** False for plan-mode / read-only turns and delegated children: they may only read (`state`, `read`). */
    readonly canControl: boolean;
    readonly controlRefusal?: string;
}

/**
 * HTTP side of the agent office tools.
 *
 * - `POST /qaap/api/agent-office/<op>` (`open`, `state`, `read`, `goto`, `find`): called by the per-task MCP shim. The
 *   token must hold the `office` scope; on a tenant backend it must belong to this tenant. Owner, conversation and
 *   workspace come from the token's task, never from the body. `open` validates the file path against the task's
 *   workspace, then the owner's Work Hub client opens the viewer. Behind `QAAP_AGENT_OFFICE_TOOLS` + `QAAP_PLUGINS`.
 * - `GET /qaap/api/agent-office/file?conversationId=&path=`: the Work Hub fetches the bytes of a workspace office file
 *   for the viewer. Session-authenticated; the signed-in user must own the conversation's workspace. Bytes never go
 *   over the live stream.
 */
@injectable()
export class QaapAgentOfficeEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapAgentPreviewLiveBroker) @optional()
    protected readonly liveBroker?: QaapAgentPreviewLiveBroker;

    configure(app: Application): void {
        app.get(QAAP_AGENT_OFFICE_FILE_PATH, (req, res) => {
            this.handleFile(req, res);
        });
        app.put(QAAP_AGENT_OFFICE_FILE_PATH, raw({ type: 'application/octet-stream', limit: QAAP_AGENT_OFFICE_MAX_BYTES, inflate: false }), (req, res) => {
            this.handleFile(req, res);
        });
        for (const operation of Object.keys(QAAP_AGENT_OFFICE_ROUTES) as QaapAgentOfficeOperation[]) {
            const route = QAAP_AGENT_OFFICE_ROUTES[operation];
            app.post(`${QAAP_AGENT_OFFICE_API_PATH}${route}`, json({ limit: BODY_LIMIT }), (req, res) => {
                void this.handle(req, res, operation).catch(error => this.internal(res, error));
            });
        }
    }

    protected async handle(req: Request, res: Response, operation: QaapAgentOfficeOperation): Promise<void> {
        try {
            if (!isQaapAgentOfficeToolsEnabled(this.env())) {
                this.fail(res, 'disabled', 'The office tools are off on this server.');
                return;
            }
            const { caller, body } = this.agentCaller(req);
            const parsed = QAAP_AGENT_OFFICE_PARSERS[operation](body);
            if (!parsed.ok) {
                this.fail(res, 'invalid-request', parsed.error);
                return;
            }
            if (!caller.canControl && !QAAP_AGENT_OFFICE_READ_OPERATIONS.has(operation)) {
                this.fail(res, 'read-only', caller.controlRefusal ?? 'This turn may only read the Office viewer.');
                return;
            }
            if (isSpreadsheetMutation(operation) && this.store.get(caller.conversationId)?.cwd !== caller.cwd) {
                this.fail(res, 'forbidden', 'The task and the viewer must use the same workspace to edit a workbook.');
                return;
            }
            let request: unknown = parsed.value;
            if (operation === 'open') {
                const open = parsed.value as QaapAgentOfficeOpenRequest;
                const file = resolveQaapAgentOfficeFile(caller.cwd, open.path);
                if (!file.ok) {
                    this.fail(res, file.refusal === 'too-large' ? 'too-large' : file.refusal === 'not-found' ? 'not-found'
                        : file.refusal === 'forbidden' ? 'forbidden' : 'invalid-request', file.message);
                    return;
                }
                request = { path: open.path, app: file.app };
            }
            const outcome = await this.dispatch(caller, operation, request);
            if (!outcome) {
                this.fail(res, 'not-open', QAAP_AGENT_OFFICE_NOT_OPEN_MESSAGE);
                return;
            }
            if (!outcome.ok) {
                this.fail(res, 'viewer-error', outcome.error);
                return;
            }
            const checked = parseQaapOfficeResult(operation, outcome.result);
            if (!checked.ok) {
                this.fail(res, 'viewer-error', checked.error);
                return;
            }
            if (isSpreadsheetMutation(operation) && checked.value.workspacePath !== (parsed.value as QaapAgentOfficeOpenRequest).path) {
                this.fail(res, 'viewer-error', 'The viewer did not confirm the requested workbook.');
                return;
            }
            if (!res.headersSent) {
                res.json(checked.value);
            }
        } catch (error) {
            if (error instanceof QaapAgentOfficeError) {
                this.fail(res, error.code, error.message);
                return;
            }
            throw error;
        }
    }

    /** Sends the command to the owner's Work Hub clients; `undefined` when no viewer answers. */
    protected async dispatch(
        caller: QaapAgentOfficeCaller,
        operation: QaapAgentOfficeOperation,
        request: unknown,
    ): Promise<QaapAgentPreviewLiveCommandOutcome | undefined> {
        if (!this.liveBroker) {
            return undefined;
        }
        return this.liveBroker.dispatchOfficeCommand(caller.ownerLogin, {
            conversationId: caller.conversationId,
            operation,
            request: request as never,
            action: qaapAgentOfficeAction(operation, request),
        }, QAAP_AGENT_OFFICE_COMMAND_TIMEOUT_MS);
    }

    /** `GET /qaap/api/agent-office/file`: streams one workspace office file to its signed-in owner. */
    protected handleFile(req: Request, res: Response): void {
        try {
            if (!isQaapAgentOfficeToolsEnabled(this.env())) {
                this.fail(res, 'disabled', 'The office tools are off on this server.');
                return;
            }
            const ctx = this.auth.authenticate(req);
            if (ctx.kind === 'unauthorized') {
                throw new QaapAgentOfficeError('unauthorized', 'Not signed in.');
            }
            const cwd = this.projectFolder(req, ctx);
            const rawPath = typeof req.query.path === 'string' ? req.query.path : undefined;
            if (req.method === 'PUT') {
                const revision = req.header('If-None-Match') === '*' ? '*' : req.header('If-Match');
                void saveOfficeWorkbook(cwd, rawPath, req.body, revision).then(saved => {
                    res.json({ revision: saved });
                }).catch(error => {
                    if (error instanceof QaapAgentOfficeError) {
                        this.fail(res, error.code, error.message);
                    } else {
                        this.internal(res, error);
                    }
                });
                return;
            }
            if (req.query.list === 'xlsx' || req.query.list === 'csv') {
                res.setHeader('Cache-Control', 'no-store');
                res.json({ paths: listProjectFiles(cwd, req.query.list === 'csv' ? QAAP_PROJECT_TABLE : /\.xlsx$/i) });
                return;
            }
            if (typeof req.query.table === 'string') {
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.type('text/plain').send(readProjectTable(cwd, req.query.table));
                return;
            }
            const file = resolveQaapAgentOfficeFile(cwd, rawPath);
            if (!file.ok) {
                throw new QaapAgentOfficeError(
                    file.refusal === 'too-large' ? 'too-large' : file.refusal === 'not-found' ? 'not-found'
                        : file.refusal === 'forbidden' ? 'forbidden' : 'invalid-request',
                    file.message,
                );
            }
            if (req.query.revision === '1') {
                res.setHeader('Cache-Control', 'no-store');
                res.json({ revision: officeRevision(fs.statSync(file.absolutePath)) });
                return;
            }
            res.status(200);
            res.setHeader('Content-Type', QAAP_AGENT_OFFICE_MIME_TYPES[file.app]);
            res.setHeader('Content-Length', String(file.size));
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            const stream = fs.createReadStream(file.absolutePath);
            stream.once('open', fd => {
                if (file.app === 'spreadsheets') {
                    res.setHeader('ETag', officeRevision(fs.fstatSync(fd)));
                }
            });
            stream.on('error', () => {
                if (!res.headersSent) {
                    this.fail(res, 'not-found', 'The file could not be read.');
                } else {
                    res.destroy();
                }
            });
            stream.pipe(res);
        } catch (error) {
            if (error instanceof QaapAgentOfficeError) {
                this.fail(res, error.code, error.message);
                return;
            }
            this.internal(res, error);
        }
    }

    /** The project a file request is about: the one of a conversation, or the folder chosen for a chat that has not started. */
    protected projectFolder(req: Request, ctx: QaapGithubAuthContext): string {
        const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
        const conversationId = text(req.query.conversationId);
        const folder = text(req.query.cwd);
        if (!conversationId && folder) {
            const resolved = this.auth.resolveOwnedRepositoryCwd(ctx, folder);
            if (resolved.kind !== 'ok') {
                throw new QaapAgentOfficeError('forbidden', 'This workspace path is not yours.');
            }
            return resolved.cwd;
        }
        if (!conversationId || conversationId.length > MAX_CONVERSATION_ID_LENGTH) {
            throw new QaapAgentOfficeError('invalid-request', 'conversationId is required.');
        }
        const conversation = this.store.get(conversationId);
        if (!conversation) {
            throw new QaapAgentOfficeError('not-found', 'No such conversation.');
        }
        if (ctx.kind !== 'skip' && !this.auth.ownsWorkspacePath(ctx, conversation.cwd)) {
            throw new QaapAgentOfficeError('forbidden', 'This workspace path is not yours.');
        }
        return conversation.cwd;
    }

    /** The caller of a shim request, from its token's task. Throws {@link QaapAgentOfficeError} when refused. */
    protected agentCaller(req: Request): { caller: QaapAgentOfficeCaller; body: unknown } {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                throw new QaapAgentOfficeError('forbidden', 'This tenant backend does not know its tenant, so it refuses office requests.');
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'office', ownerCheck);
        if (!result.ok) {
            throw result.reason === 'invalid'
                ? new QaapAgentOfficeError('unauthorized', 'Invalid or expired office token.')
                : new QaapAgentOfficeError('forbidden', result.reason === 'scope' ? 'This task has no office tools.' : 'The office token belongs to another tenant.');
        }
        // A local runtime (desktop, `start:browser`) has no signed-in user: its tasks carry no owner and are claimed as
        // the local login. A hosted tenant backend always needs the owner.
        const owner = result.grant.owner || (ownerCheck ? undefined : canonicalQaapTenantLogin(''));
        if (result.grant.oneShot || !owner) {
            throw new QaapAgentOfficeError('forbidden', 'This task has no office tools.');
        }
        const turn = this.store.taskToConversation.get(result.grant.taskId);
        const task = this.store.findTaskById(result.grant.taskId);
        if (!turn || !task) {
            throw new QaapAgentOfficeError('forbidden', 'The office token is not attached to a conversation turn.');
        }
        const conversation = this.store.get(turn.conversationId);
        const parentId = conversation?.parentConversationId;
        const child = task.delegationRole === 'child' || !!parentId;
        const readOnly = task.readOnlyWorkspace === true;
        const caller: QaapAgentOfficeCaller = {
            ownerLogin: owner,
            // A delegated child addresses its parent's Office viewer, read-only (as the preview tools do).
            conversationId: child && parentId ? parentId : turn.conversationId,
            cwd: child && parentId ? (this.store.get(parentId)?.cwd ?? task.cwd) : task.cwd,
            canControl: !child && !readOnly,
            ...(child ? { controlRefusal: 'A delegated child may only read its parent\'s Office viewer (office_state, office_read).' }
                : readOnly ? { controlRefusal: 'This is a read-only (plan) turn: it may only read the Office viewer (office_state, office_read).' } : {}),
        };
        return { caller, body: req.body };
    }

    protected fail(res: Response, code: QaapAgentOfficeErrorCode, error: string): void {
        if (!res.headersSent) {
            res.status(QAAP_AGENT_OFFICE_ERROR_STATUS[code]).json({ error, code });
        }
    }

    protected internal(res: Response, error: unknown): void {
        console.warn('[qaap-agent-office] request failed:', error instanceof Error ? error.message : String(error));
        this.fail(res, 'internal', 'The office request failed.');
    }

    /** Process env; a seam for tests. */
    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}

/** Caps the text a viewer returns (see {@link capQaapAgentOfficeFields}); kept as the endpoint's named seam. */
export function capOfficeResult(result: unknown): unknown {
    return capQaapAgentOfficeFields(result);
}
