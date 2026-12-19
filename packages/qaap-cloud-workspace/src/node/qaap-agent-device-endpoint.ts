// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_DEVICE_API_PATH,
    QAAP_AGENT_DEVICE_ROUTES,
    QAAP_DEVICE_ERROR_STATUS,
    type QaapAgentDeviceOperation,
    QAAP_DEVICE_RUN_MAX_TIMEOUT_MS,
    type QaapDeviceCaller,
    type QaapDeviceCloseRequest,
    type QaapDeviceErrorBody,
    type QaapDeviceErrorCode,
    type QaapDeviceListRequest,
    type QaapDeviceOpenRequest,
    type QaapDevicePlatform,
    type QaapDeviceRunRequest,
    type QaapDeviceScreenshotRequest,
    QaapDeviceError,
    QaapDeviceServiceApi,
    QaapDevicesEnablement,
} from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { parseQaapDeviceFindRequest, parseQaapDeviceFlowRequest } from '@theia/qaap-devices/lib/common/qaap-device-flow';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';

const BODY_LIMIT = '64kb';
const MAX_ID_LENGTH = 256;
const MAX_HOST_ID_LENGTH = 64;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 1024;
const RUN_TIMEOUT_MIN_MS = 1000;

/** The operations a read-only turn (plan mode, delegated child) may call: reads only, never input. */
const READ_ONLY_OPERATIONS: ReadonlySet<QaapAgentDeviceOperation> = new Set<QaapAgentDeviceOperation>(['list', 'screenshot', 'find']);
const READ_ONLY_MESSAGE = 'This turn may only list devices, take screenshots and find elements.';

function invalid(message: string): QaapDeviceError {
    return new QaapDeviceError('invalid', message);
}

/** The JSON object of a request body; an absent body is an empty object. Unknown fields are ignored by the parsers. */
function objectBody(body: unknown): Record<string, unknown> {
    if (body === undefined) {
        return {};
    }
    if (typeof body !== 'object' || !body || Array.isArray(body)) {
        throw invalid('The request body must be a JSON object.');
    }
    return body as Record<string, unknown>;
}

function optionalText(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
    const value = body[key];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
        throw invalid(`"${key}" must be a non-empty string of at most ${maxLength} characters.`);
    }
    return value.trim();
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
    const value = body[key];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        throw invalid(`"${key}" must be true or false.`);
    }
    return value;
}

function parsePlatform(body: Record<string, unknown>): QaapDevicePlatform | undefined {
    const value = body.platform;
    if (value === undefined) {
        return undefined;
    }
    if (value !== 'ios' && value !== 'android') {
        throw invalid('"platform" must be "ios" or "android".');
    }
    return value;
}

function parseArgs(body: Record<string, unknown>): readonly string[] {
    const value = body.args;
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGS) {
        throw invalid(`"args" must be an array of 1 to ${MAX_ARGS} strings.`);
    }
    return value.map(item => {
        if (typeof item !== 'string' || item.length > MAX_ARG_LENGTH) {
            throw invalid(`every entry of "args" must be a string of at most ${MAX_ARG_LENGTH} characters.`);
        }
        return item;
    });
}

/** Refuses a timeout outside the range, with the reason: a larger one is never silently clamped. */
function parseTimeout(body: Record<string, unknown>): number | undefined {
    const value = body.timeoutMs;
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < RUN_TIMEOUT_MIN_MS) {
        throw invalid(`"timeoutMs" must be an integer from ${RUN_TIMEOUT_MIN_MS} to ${QAAP_DEVICE_RUN_MAX_TIMEOUT_MS}.`);
    }
    if (value > QAAP_DEVICE_RUN_MAX_TIMEOUT_MS) {
        throw invalid(`"timeoutMs" is ${value}: the longest allowed is ${QAAP_DEVICE_RUN_MAX_TIMEOUT_MS} (5 minutes). Refused, not clamped.`);
    }
    return value;
}

/**
 * HTTP side of the agent device tools (`device_list`, `device_open`, `device_run`, `device_screenshot`, `device_close`),
 * under {@link QAAP_AGENT_DEVICE_API_PATH}. Called by the per-task MCP shim with the task's delegation token, which must
 * hold the `device` scope (on a tenant backend it must belong to this tenant). The conversation and the working
 * directory come from the token's task, never from the body. Read-only turns and delegated children may only list
 * and take screenshots. Every failure answers `{ error: { code, message } }` with the status of its code.
 */
@injectable()
export class QaapAgentDeviceEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapDeviceServiceApi) @optional()
    protected readonly devices: QaapDeviceServiceApi | undefined;

    /** Per-owner plugin state; absent only in test containers, where device support alone decides. */
    @inject(QaapDevicesEnablement) @optional()
    protected readonly enablement: QaapDevicesEnablement | undefined;

    configure(app: Application): void {
        // A body the parser refuses (malformed or too large) is answered in the same shape, without the body.
        const refuseMalformed = (_error: unknown, _req: Request, res: Response, _next: NextFunction): void => {
            this.fail(res, invalid('The request body is malformed or too large.'));
        };
        for (const operation of Object.keys(QAAP_AGENT_DEVICE_ROUTES) as QaapAgentDeviceOperation[]) {
            app.post(`${QAAP_AGENT_DEVICE_API_PATH}${QAAP_AGENT_DEVICE_ROUTES[operation]}`, json({ limit: BODY_LIMIT }),
                (req: Request, res: Response) => {
                    void this.handle(req, res, operation);
                },
                refuseMalformed);
        }
    }

    protected async handle(req: Request, res: Response, operation: QaapAgentDeviceOperation): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        try {
            // `close` is let through while the plugin is off: a device left open must still be closed and shut down.
            const closing = operation === 'close';
            if (!closing && !this.devices?.isEnabled()) {
                throw new QaapDeviceError('disabled', 'Device support is off on this server.');
            }
            const { caller, owner } = this.requireAuthorizedCaller(req);
            // The owner's plugin switch covers every operation, the read-only ones included, except close.
            if (!closing && this.enablement && !(await this.enablement.isEnabledFor(owner))) {
                throw new QaapDeviceError('disabled', 'The Qaaq Devices plugin is turned off for this account.');
            }
            if (caller.readOnly && !READ_ONLY_OPERATIONS.has(operation)) {
                throw new QaapDeviceError('forbidden', READ_ONLY_MESSAGE);
            }
            const result = await this.invoke(operation, caller, req.body);
            if (!res.headersSent) {
                res.json(result);
            }
        } catch (error) {
            this.fail(res, error);
        }
    }

    protected async invoke(operation: QaapAgentDeviceOperation, caller: QaapDeviceCaller, rawBody: unknown): Promise<unknown> {
        const service = this.devices;
        if (!service) {
            throw new QaapDeviceError('disabled', 'Device support is off on this server.');
        }
        if (operation === 'list') {
            const body = objectBody(rawBody);
            const request: QaapDeviceListRequest = { hostId: optionalText(body, 'hostId', MAX_HOST_ID_LENGTH) };
            return service.list(caller, request);
        }
        if (operation === 'open') {
            const body = objectBody(rawBody);
            const request: QaapDeviceOpenRequest = {
                hostId: optionalText(body, 'hostId', MAX_HOST_ID_LENGTH),
                deviceId: optionalText(body, 'deviceId', MAX_ID_LENGTH),
                platform: parsePlatform(body),
            };
            return service.open(caller, request);
        }
        if (operation === 'run') {
            const body = objectBody(rawBody);
            const request: QaapDeviceRunRequest = {
                hostId: optionalText(body, 'hostId', MAX_HOST_ID_LENGTH),
                deviceId: optionalText(body, 'deviceId', MAX_ID_LENGTH),
                args: parseArgs(body),
                timeoutMs: parseTimeout(body),
            };
            return service.run(caller, request);
        }
        if (operation === 'screenshot') {
            const body = objectBody(rawBody);
            const request: QaapDeviceScreenshotRequest = {
                hostId: optionalText(body, 'hostId', MAX_HOST_ID_LENGTH),
                deviceId: optionalText(body, 'deviceId', MAX_ID_LENGTH),
            };
            return service.screenshot(caller, request);
        }
        if (operation === 'flow') {
            return service.flow(caller, parseQaapDeviceFlowRequest(objectBody(rawBody)));
        }
        if (operation === 'find') {
            return service.find(caller, parseQaapDeviceFindRequest(objectBody(rawBody)));
        }
        const closeBody = objectBody(rawBody);
        const closeRequest: QaapDeviceCloseRequest = {
            hostId: optionalText(closeBody, 'hostId', MAX_HOST_ID_LENGTH),
            deviceId: optionalText(closeBody, 'deviceId', MAX_ID_LENGTH),
            shutdown: optionalBoolean(closeBody, 'shutdown'),
        };
        return service.close(caller, closeRequest);
    }

    /**
     * The caller of a shim request, from its token's task. Throws {@link QaapDeviceError} when refused. Read-only is
     * the task's: a plan-mode turn or a delegated child.
     */
    protected requireAuthorizedCaller(req: Request): { readonly caller: QaapDeviceCaller; readonly owner: string } {
        const env = this.env();
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                throw new QaapDeviceError('forbidden', 'This tenant backend does not know its tenant, so it refuses device requests.');
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const result = this.tokens.authorize(req.header(QAAP_AGENT_DELEGATION_TOKEN_HEADER), 'device', ownerCheck);
        if (!result.ok) {
            throw result.reason === 'invalid'
                ? new QaapDeviceError('unauthorized', 'Invalid or expired device token.')
                : new QaapDeviceError('forbidden', result.reason === 'scope' ? 'This task has no device tools.' : 'The device token belongs to another tenant.');
        }
        // A local runtime (desktop) has no signed-in user: its tasks carry no owner. A hosted tenant backend always needs one.
        const owner = result.grant.owner || (ownerCheck ? undefined : canonicalQaapTenantLogin(''));
        if (result.grant.oneShot || !owner) {
            throw new QaapDeviceError('forbidden', 'This task has no device tools.');
        }
        const task = this.store.findTaskById(result.grant.taskId);
        if (!task) {
            throw new QaapDeviceError('forbidden', 'The device token is not attached to a task.');
        }
        const turn = this.store.taskToConversation.get(result.grant.taskId);
        // A delegated child sees its parent's open device (read-only): it acts for the parent conversation, as the
        // office and preview tools do.
        const parentId = turn ? this.store.get(turn.conversationId)?.parentConversationId : undefined;
        const child = task.delegationRole === 'child' || !!parentId;
        return {
            caller: {
                kind: 'agent',
                conversationId: child && parentId ? parentId : (turn?.conversationId ?? result.grant.taskId),
                cwd: result.grant.workspace,
                readOnly: task.readOnlyWorkspace === true || child,
            },
            owner,
        };
    }

    /** Answers a failure with its code's status. Only a fixed message for unexpected errors: they may quote a body. */
    protected fail(res: Response, error: unknown): void {
        if (res.headersSent) {
            return;
        }
        const code: QaapDeviceErrorCode = error instanceof QaapDeviceError ? error.code : 'failed';
        if (!(error instanceof QaapDeviceError)) {
            console.warn('[qaap-agent-device] request failed.');
        }
        const message = error instanceof QaapDeviceError ? error.message : 'The device request failed.';
        const body: QaapDeviceErrorBody = { error: { code, message } };
        res.status(QAAP_DEVICE_ERROR_STATUS[code]).json(body);
    }

    /** Process env; a seam for tests. */
    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
