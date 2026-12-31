// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { Transform } from 'stream';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import {
    createQaapTenantBackendAssertion,
    isQaapTenantBackendMode,
    QAAP_TENANT_BACKEND_ASSERTION_HEADER,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    QAAP_HANDOFF_CONVERSATIONS_PATH,
    QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
    QAAP_HANDOFF_IMPORT_PATH,
    QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS,
    QAAP_HANDOFF_DEVICE_REQUESTS_PATH,
    QAAP_HANDOFF_MAX_ARMED_TTL_MS,
    QAAP_HANDOFF_MAX_BODY_BYTES,
    QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES,
    QAAP_HANDOFF_MIRROR_PATH,
    type QaapHandoffErrorCode,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { resolveQaapReposRoot, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapFrameCheckRateLimiter } from '@theia/qaap-shared-core/lib/node/qaap-frame-check-guard';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { decodeQaapHandoffFrame, encodeQaapHandoffFrame, readQaapHandoffBody } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import { QaapBillingStore } from './qaap-billing-store';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapHandoffConversationService, type QaapHandoffCaller } from './qaap-handoff-conversation-service';
import { QaapHandoffDeviceBroker, type QaapRemoteSubmission, type QaapRemoteSubmitResult } from './qaap-handoff-device-broker';
import { QaapHandoffLinkStore } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-store';
import { resolveQaapPublicOrigin } from '@theia/qaap-shared-core/lib/node/qaap-github-oauth-config';
import {
    isQaapRemoteCommandRequest,
    isQaapRemoteControlEnabled,
    isQaapRemoteDeviceResultsRequest,
    QAAP_HANDOFF_DEVICE_RESULTS_PATH,
    QAAP_REMOTE_COMMAND_RATE_PER_MINUTE,
    QAAP_REMOTE_LIVE_MAX_BYTES,
    QAAP_REMOTE_LIVE_RATE_BURST,
    QAAP_REMOTE_LIVE_RATE_PER_SECOND,
    QAAP_REMOTE_MESSAGE_MAX_BODY_BYTES,
    QAAP_REMOTE_WATCH_RATE_PER_MINUTE,
    qaapRemoteAuthorizePath,
    qaapRemoteCommandBodyBytes,
    type QaapRemoteAuthorizeResponse,
    type QaapRemoteLiveResponse,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';

type QaapHandoffRoute = 'import' | 'export' | 'lease' | 'heartbeat' | 'mirror' | 'activate' | 'deviceRequests' | 'sendToDevice' | 'pull' | 'deviceAck' | 'deviceClaim'
    | 'remoteCommand' | 'remoteAuthorize' | 'deviceLive' | 'deviceResults';

/**
 * The tenant's remote-control methods of the conversation service (`doc/qaap-remote-live-control.md` §1.4, §2.1). The control
 * plane reaches them through this port until the service declares them.
 */
export interface QaapRemoteConversationPort {
    authorizeRemote(caller: QaapHandoffCaller, id: string): QaapRemoteAuthorizeResponse;
    receiveLive(caller: QaapHandoffCaller, id: string, header: unknown, deviceId: string | undefined): QaapRemoteLiveResponse;
}

/** A conversation id as a handoff route may carry it (same pattern as the protocol's). */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Set by the control plane (never copied from a request) on what it forwards for a linked desktop: which device asks. */
const DEVICE_HEADER = 'x-qaap-handoff-device-id';

/** Imports and exports running at once per login (each holds up to ~116 MB in memory). */
const MAX_CONCURRENT_TRANSFERS = 2;
/** The "Run in <computer>" body: a device id plus a first message; the whole JSON body is at most QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES. */
const SEND_TO_DEVICE_BODY_BYTES = QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES;

/**
 * How long past an armed heartbeat's `armedUntil` the control plane keeps the tenant awake (the 10 s armed sweep plus a
 * cold promotion), so a sleeping laptop's mirror can still be promoted.
 */
const ARMED_TENANT_GRACE_MS = 60_000;

/** Largest JSON answer the control plane reads from a tenant for one of its own calls (a family's requests, an authorization). */
const MAX_TENANT_ANSWER_BYTES = 1024 * 1024;

/** Upper bound for one transfer (a cold tenant start, a clone and a 100 MB bundle on a slow link). */
const TRANSFER_TIMEOUT_MS = 10 * 60_000;

const STATUS_BY_CODE: Readonly<Record<QaapHandoffErrorCode, number>> = {
    bad_request: 400,
    not_linked: 401,
    not_found: 404,
    not_owner: 404,
    stale_epoch: 409,
    busy: 409,
    device_outdated: 409,
    already_in_cloud: 409,
    conflict: 409,
    cloud_sign_in_required: 409,
    plan_required: 402,
    bundle_too_large: 413,
    return_too_large: 413,
    bundle_invalid: 422,
    no_remote_base: 422,
    no_remote: 422,
    secrets_in_unpushed_commits: 422,
    not_github_remote: 422,
    repository_unavailable: 422,
    snapshot_failed: 500,
    cloud_unreachable: 502,
    transfer_interrupted: 502,
    device_offline: 409,
    device_not_found: 404,
    family_ineligible: 422,
};

/**
 * HTTP side of moving conversations between the desktop and the cloud (`doc/qaap-cloud-handoff.md`, step 3):
 *
 * - `POST /qaap/api/handoff/conversations/import` (framed body), `POST …/:id/export`, `GET …/:id/lease`,
 *   `POST …/:id/heartbeat`, and for the automatic handoff (`doc/qaap-auto-cloud-handoff.md`) `POST …/mirror` (framed body)
 *   and `POST …/:id/activate`.
 * - On a control plane with per-tenant backends these paths are control-plane only (`isControlPlanePath`): the caller
 *   must hold a desktop link token (`QAAP_HANDOFF_LINK_TOKEN_ROUTES`), and the request is streamed to THAT login's
 *   tenant backend with the usual tenant assertion (the token itself never crosses). Without a GitHub session for the
 *   login there is no assertion to mint: 409 `cloud_sign_in_required`.
 * - In a tenant backend only the control plane's assertion authenticates; a shared hosted backend accepts the link
 *   token directly. The desktop runtime is the client of these routes, never their server (404).
 *
 * Everything answers 404 while `QAAP_CLOUD_HANDOFF` is off.
 */
@injectable()
export class QaapHandoffConversationEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapHandoffConversationService)
    protected readonly service: QaapHandoffConversationService;

    @inject(QaapGithubSessionStore) @optional()
    protected readonly sessions: QaapGithubSessionStore | undefined;

    @inject(QaapDockerOrchestrator) @optional()
    protected readonly docker: QaapDockerOrchestrator | undefined;

    @inject(QaapHandoffLinkStore) @optional()
    protected readonly links: QaapHandoffLinkStore | undefined;

    @inject(QaapHandoffDeviceBroker) @optional()
    protected readonly broker: QaapHandoffDeviceBroker | undefined;

    @inject(QaapBillingStore) @optional()
    protected readonly billing: QaapBillingStore | undefined;

    @inject(QaapTenantActivityTracker) @optional()
    protected readonly activity: QaapTenantActivityTracker | undefined;

    /** Imports and exports per login: 10 per minute (each can carry 100 MB). */
    protected readonly transferLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** Mirrors per login: the same 10 per minute as imports, in their own bucket so a mirror never starves a real move. */
    protected readonly mirrorLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** Long polls per login (a desktop polls about every 25 s; this only stops a runaway client). */
    protected readonly pollLimiter = new QaapFrameCheckRateLimiter(30, 1, 10_000);
    /** "Move to device" taps per login. */
    protected readonly sendLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** Follow-up messages and stops per login (remote control). */
    protected readonly commandLimiter = new QaapFrameCheckRateLimiter(QAAP_REMOTE_COMMAND_RATE_PER_MINUTE, QAAP_REMOTE_COMMAND_RATE_PER_MINUTE / 60, 10_000);
    /** Watches per login (remote control). */
    protected readonly watchLimiter = new QaapFrameCheckRateLimiter(QAAP_REMOTE_WATCH_RATE_PER_MINUTE, QAAP_REMOTE_WATCH_RATE_PER_MINUTE / 60, 10_000);
    /** Live pushes per login (remote control): a burst, then a steady rate. */
    protected readonly liveLimiter = new QaapFrameCheckRateLimiter(QAAP_REMOTE_LIVE_RATE_BURST, QAAP_REMOTE_LIVE_RATE_PER_SECOND, 10_000);
    /** Imports and exports running now, per login (a tenant backend serves one login). */
    protected readonly activeTransfers = new Map<string, number>();

    configure(app: Application): void {
        app.post(QAAP_HANDOFF_IMPORT_PATH, (req, res) => this.handle(req, res, 'import'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/export`, (req, res) => this.handle(req, res, 'export'));
        app.get(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/lease`, (req, res) => this.handle(req, res, 'lease'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/heartbeat`, (req, res) => this.handle(req, res, 'heartbeat'));
        app.post(QAAP_HANDOFF_MIRROR_PATH, (req, res) => this.handle(req, res, 'mirror'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/activate`, (req, res) => this.handle(req, res, 'activate'));
        app.get(QAAP_HANDOFF_DEVICE_REQUESTS_PATH, (req, res) => this.handle(req, res, 'deviceRequests'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/send-to-device`, (req, res) => this.handle(req, res, 'sendToDevice'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/pull`, (req, res) => this.handle(req, res, 'pull'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/device-ack`, (req, res) => this.handle(req, res, 'deviceAck'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/device-claim`, (req, res) => this.handle(req, res, 'deviceClaim'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/remote-command`, (req, res) => this.handle(req, res, 'remoteCommand'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/remote-authorize`, (req, res) => this.handle(req, res, 'remoteAuthorize'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/device-live`, (req, res) => this.handle(req, res, 'deviceLive'));
        app.post(QAAP_HANDOFF_DEVICE_RESULTS_PATH, (req, res) => this.handle(req, res, 'deviceResults'));
    }

    /** The backend is shutting down: the sweeps stop with it, and the held remote commands and polls are answered. */
    onStop(): void {
        this.service.stop();
        this.broker?.stop();
    }

    /** The tenant's remote-control methods, reached through the port until the service declares them. */
    protected get remoteService(): QaapRemoteConversationPort {
        return this.service as unknown as QaapRemoteConversationPort;
    }

    protected isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
        return isQaapCloudHandoffEnabled(env) && !(isQaapDesktopRuntime(env) && !isQaapHostedEnvironment(env) && !isQaapTenantBackendMode(env));
    }

    /** A control plane in front of per-tenant backends forwards; a tenant or a shared backend serves. */
    protected isForwardingControlPlane(env: NodeJS.ProcessEnv = process.env): boolean {
        return !isQaapTenantBackendMode(env) && !!this.docker?.isBackendPerTenantEnabled();
    }

    protected async handle(req: Request, res: Response, route: QaapHandoffRoute): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        if (!this.isEnabled()) {
            res.status(404).end();
            return;
        }
        try {
            if (route === 'remoteCommand' || route === 'deviceResults') {
                // The control plane answers these itself (the phone's request, the computer's link token); a tenant never does.
                if (isQaapTenantBackendMode() || !isQaapRemoteControlEnabled()) {
                    res.status(404).end();
                    return;
                }
                if (route === 'remoteCommand') {
                    await this.handleRemoteCommand(req, res);
                } else {
                    await this.handleDeviceResults(req, res);
                }
                return;
            }
            if (route === 'remoteAuthorize' && !isQaapTenantBackendMode()) {
                // Only a tenant answers it, to the control plane's assertion: never reachable from outside.
                res.status(404).end();
                return;
            }
            if (route === 'deviceLive') {
                if (!isQaapRemoteControlEnabled()) {
                    res.status(404).end();
                    return;
                }
                const record = isQaapTenantBackendMode() ? undefined : this.auth.resolveHandoffLinkToken(req);
                if (record && !this.liveLimiter.tryTake(record.login.toLowerCase())) {
                    res.set('Retry-After', '1').status(429).json({ error: 'busy', message: nls.localize('theia/qaap/handoff/tooMany', 'Too many transfers; wait a few seconds.') });
                    return;
                }
            }
            if (route === 'deviceRequests') {
                // Answered by the control plane itself (presence, no tenant): nothing in a tenant serves it.
                if (isQaapTenantBackendMode()) {
                    res.status(404).end();
                    return;
                }
                await this.handleDeviceRequests(req, res);
                return;
            }
            if (route === 'sendToDevice' && !isQaapTenantBackendMode()) {
                await this.handleSendToDevice(req, res);
                return;
            }
            if (this.isForwardingControlPlane()) {
                await this.forward(req, res, route);
                return;
            }
            let caller: QaapHandoffCaller | undefined;
            let sharedDeviceId: string | undefined;
            if (isQaapTenantBackendMode()) {
                // Only the control plane's assertion: a link token is never honoured inside a tenant.
                const ctx = this.auth.authenticate(req);
                caller = ctx.kind === 'authenticated' ? ctx : undefined;
                // A browser session proxied here (any path spelling) carries no handoff purpose: only the control plane's
                // forwarding of a link-token request signs one.
                if (caller && this.auth.tenantAssertionPurpose(req) !== 'handoff') {
                    this.auth.logSecurityEvent('handoff_purpose_missing', { userLogin: caller.userLogin, route });
                    res.status(403).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/linkOnly', 'Only a linked desktop app can call this.') });
                    return;
                }
            } else {
                caller = this.callerFromLinkToken(req);
                sharedDeviceId = this.auth.resolveHandoffLinkToken(req)?.id;
            }
            if (!caller) {
                res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/linkRequired', 'Link this desktop app to Qaaq cloud first.') });
                return;
            }
            await this.serve(req, res, route, caller, sharedDeviceId ?? this.deviceIdOf(req));
        } catch (error) {
            this.sendError(res, error);
        }
    }

    /** The device a forwarded request is for: only the control plane's header, trusted because the assertion verified. */
    protected deviceIdOf(req: Request): string | undefined {
        const value = req.headers[DEVICE_HEADER];
        return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : undefined;
    }

    /** A shared backend (no per-tenant split): the link token's login, acting with its newest GitHub session. */
    protected callerFromLinkToken(req: Request): QaapHandoffCaller | undefined {
        const record = this.auth.resolveHandoffLinkToken(req);
        if (!record) {
            return undefined;
        }
        const session = this.sessions?.listSessionsForLogin(record.login)[0];
        if (!session) {
            throw new QaapHandoffError('cloud_sign_in_required', nls.localize('theia/qaap/handoff/signInRequired',
                'Sign in to Qaaq cloud in the browser once, then try again.'));
        }
        return { kind: 'authenticated', userLogin: record.login, session, sessionId: `handoff-link:${record.id}` };
    }

    protected async serve(req: Request, res: Response, route: QaapHandoffRoute, caller: QaapHandoffCaller, deviceId?: string): Promise<void> {
        const id = req.params.id as string ?? '';
        if ((route === 'export' || route === 'heartbeat' || route === 'activate' || route === 'pull' || route === 'deviceAck' || route === 'deviceClaim' || route === 'sendToDevice' || route === 'remoteAuthorize')
            && !req.is('application/json')) {
            res.status(415).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/jsonOnly', 'Send this request as JSON.') });
            return;
        }
        const release = this.admitTransfer(res, caller.userLogin, route);
        if (!release) {
            return;
        }
        try {
            await this.serveAdmitted(req, res, route, caller, id, deviceId);
        } finally {
            release();
        }
    }

    /**
     * Imports, exports and mirrors are rate limited (10/min each) and at most {@link MAX_CONCURRENT_TRANSFERS} run at once per login;
     * a refusal is answered here (429 `busy`) and `undefined` returned. The returned function ends the transfer.
     */
    protected admitTransfer(res: Response, login: string, route: QaapHandoffRoute): (() => void) | undefined {
        if (route !== 'import' && route !== 'export' && route !== 'mirror' && route !== 'pull') {
            return () => undefined;
        }
        const key = login.toLowerCase();
        const running = this.activeTransfers.get(key) ?? 0;
        const limiter = route === 'mirror' ? this.mirrorLimiter : this.transferLimiter;
        if (running >= MAX_CONCURRENT_TRANSFERS || !limiter.tryTake(key)) {
            res.set('Retry-After', '10').status(429).json({ error: 'busy', message: nls.localize('theia/qaap/handoff/tooMany', 'Too many transfers; wait a few seconds.') });
            return undefined;
        }
        this.activeTransfers.set(key, running + 1);
        let released = false;
        return () => {
            if (!released) {
                released = true;
                const left = (this.activeTransfers.get(key) ?? 1) - 1;
                if (left > 0) {
                    this.activeTransfers.set(key, left);
                } else {
                    this.activeTransfers.delete(key);
                }
            }
        };
    }

    protected async serveAdmitted(req: Request, res: Response, route: QaapHandoffRoute, caller: QaapHandoffCaller, id: string, deviceId?: string): Promise<void> {
        if (route === 'import') {
            if (!req.is(QAAP_HANDOFF_FRAMING_CONTENT_TYPE)) {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badContentType', 'Unexpected request format.'));
            }
            const frame = decodeQaapHandoffFrame(await readQaapHandoffBody(req));
            const result = await this.service.importConversation(caller, frame.header, frame.bundle, deviceId);
            res.status(result.replayed ? 200 : 201).json(result);
            return;
        }
        if (route === 'mirror') {
            if (!req.is(QAAP_HANDOFF_FRAMING_CONTENT_TYPE)) {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badContentType', 'Unexpected request format.'));
            }
            const frame = decodeQaapHandoffFrame(await readQaapHandoffBody(req));
            const result = await this.service.mirrorConversation(caller, frame.header, frame.bundle, deviceId);
            res.status(result.replayed ? 200 : 201).json(result);
            return;
        }
        if (route === 'sendToDevice') {
            // Served in a tenant (or a shared backend) for the control plane, which already checked the device.
            const result = await this.service.sendToDevice(caller, id, await this.readJsonBody(req, SEND_TO_DEVICE_BODY_BYTES));
            res.json(result);
            return;
        }
        if (route === 'deviceLive') {
            // A live push: a framed header with no bundle, read with its own (larger) limit. The tenant checks it, not this.
            if (!req.is(QAAP_HANDOFF_FRAMING_CONTENT_TYPE)) {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badContentType', 'Unexpected request format.'));
            }
            const frame = decodeQaapHandoffFrame(await readQaapHandoffBody(req, QAAP_REMOTE_LIVE_MAX_BYTES));
            if (frame.bundle.length > 0) {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badContentType', 'Unexpected request format.'));
            }
            res.json(this.remoteService.receiveLive(caller, id, frame.header, deviceId));
            return;
        }
        if (route === 'remoteAuthorize') {
            res.json(this.remoteService.authorizeRemote(caller, id));
            return;
        }
        if (route === 'pull') {
            const frame = await this.service.pullConversation(caller, id, await this.readJsonBody(req), deviceId);
            const body = encodeQaapHandoffFrame(frame.header, frame.bundle);
            res.status(200).setHeader('Content-Type', QAAP_HANDOFF_FRAMING_CONTENT_TYPE);
            res.setHeader('Content-Length', String(body.length));
            res.end(body);
            return;
        }
        if (route === 'deviceClaim') {
            res.json(this.service.claimDeviceRequest(caller, id, await this.readJsonBody(req), deviceId));
            return;
        }
        if (route === 'deviceAck') {
            res.json(this.service.deviceAck(caller, id, await this.readJsonBody(req), deviceId));
            return;
        }
        if (route === 'activate') {
            const result = await this.service.activate(caller, id, await this.readJsonBody(req));
            res.status(result.replayed ? 200 : 201).json(result);
            return;
        }
        if (route === 'export') {
            const frame = await this.service.exportConversation(caller, id, await this.readJsonBody(req), deviceId);
            const body = encodeQaapHandoffFrame(frame.header, frame.bundle);
            res.status(200).setHeader('Content-Type', QAAP_HANDOFF_FRAMING_CONTENT_TYPE);
            res.setHeader('Content-Length', String(body.length));
            res.end(body);
            return;
        }
        if (route === 'lease') {
            res.json(this.service.lease(caller, id));
            return;
        }
        res.json(this.service.heartbeat(caller, id, await this.readJsonBody(req)));
    }

    /**
     * body-parser 2 no longer sets `req._body` (body-parser 1 did). A request a global parser already read is recognised by
     * what that parser leaves behind: the `req.body` it set, or an ended stream (the body can no longer be read here).
     */
    protected isBodyConsumed(req: Request): boolean {
        return req.body !== undefined || req.readableEnded;
    }

    /** A small JSON body, already parsed by a global JSON parser or read here (at most 16 KB). */
    protected async readJsonBody(req: Request, limit = 16 * 1024): Promise<unknown> {
        if (this.isBodyConsumed(req)) {
            return req.body === undefined ? {} : req.body;
        }
        const raw = await readQaapHandoffBody(req, limit);
        if (raw.length === 0) {
            return {};
        }
        try {
            return JSON.parse(raw.toString('utf8'));
        } catch {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badJson', 'Unexpected request format.'));
        }
    }

    protected sendError(res: Response, error: unknown): void {
        if (res.headersSent) {
            res.destroy();
            return;
        }
        if (error instanceof QaapHandoffError) {
            res.status(STATUS_BY_CODE[error.code] ?? 400).json({
                error: error.code, message: error.message, ...(error.details.paths?.length ? { paths: error.details.paths } : {}),
            });
            return;
        }
        console.warn('[qaap-handoff] transfer failed', error instanceof Error ? error.message : String(error));
        res.status(500).json({ error: 'snapshot_failed', message: nls.localize('theia/qaap/handoff/failed', 'The transfer failed. Try again.') });
    }

    // -----------------------------------------------------------------------------------------------------------
    // Control plane → tenant backend
    // -----------------------------------------------------------------------------------------------------------

    /**
     * Streams the request to the link token owner's tenant backend. The tenant is chosen by the token's login only
     * (never by anything in the request), the token is stripped, and the body is capped at
     * {@link QAAP_HANDOFF_MAX_BODY_BYTES} in both directions.
     */
    protected async forward(req: Request, res: Response, route: QaapHandoffRoute): Promise<void> {
        const record = this.auth.resolveHandoffLinkToken(req);
        if (!record) {
            res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/linkRequired', 'Link this desktop app to Qaaq cloud first.') });
            return;
        }
        const login = record.login;
        const session = this.sessions?.listSessionsForLogin(login)[0];
        if (!session) {
            throw new QaapHandoffError('cloud_sign_in_required', nls.localize('theia/qaap/handoff/signInRequired',
                'Sign in to Qaaq cloud in the browser once, then try again.'));
        }
        await this.requireCloudPlan(login);
        const ctx: QaapGithubAuthContext = { kind: 'authenticated', userLogin: login, session, sessionId: `handoff-link:${record.id}` };
        const root = this.auth.userWorkspaceRoot(ctx) ?? resolveUserReposRoot(resolveQaapReposRoot(), login);
        // A live push has its own, smaller limit; everything else is a transfer.
        const limit = route === 'deviceLive' ? QAAP_REMOTE_LIVE_MAX_BYTES : QAAP_HANDOFF_MAX_BODY_BYTES;
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > limit) {
            throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/tooLarge', 'The transfer is larger than the limit.'));
        }
        const endTransfer = this.admitTransfer(res, login, route);
        if (!endTransfer) {
            return;
        }
        res.once('close', endTransfer);
        const docker = this.docker!;
        if (route !== 'deviceLive') {
            // A live push does not keep the tenant awake: it only mirrors a turn that runs on the computer.
            this.activity?.touch(login, 'user');
            const release = this.activity?.beginOperation(login, `handoff:${route}:${Date.now()}`, 'user');
            res.once('close', () => release?.());
        }
        this.protectArmedTenant(login, route, req);
        const target = await docker.ensureTenantBackend(login, root);
        const assertion = createQaapTenantBackendAssertion({
            tenantLogin: login, user: session.user, githubAccessToken: session.accessToken, purpose: 'handoff',
            planId: await this.billing?.planToSign(login),
        }, docker.getTenantBackendAssertionSecret(login));
        this.auth.logSecurityEvent('handoff_forwarded', { userLogin: login, deviceId: record.id, route });
        const parsedJson = this.isBodyConsumed(req) ? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8') : undefined;
        const headers: Record<string, string> = {
            host: `${target.host}:${target.port}`,
            accept: 'application/json',
            [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: assertion,
            [DEVICE_HEADER]: record.id,
        };
        const contentType = parsedJson ? 'application/json' : req.headers['content-type'];
        if (contentType) {
            headers['content-type'] = String(contentType);
        }
        if (parsedJson) {
            headers['content-length'] = String(parsedJson.length);
        } else if (req.headers['content-length']) {
            headers['content-length'] = String(req.headers['content-length']);
        }
        await new Promise<void>(resolve => {
            const upstream = http.request({
                host: target.host, port: target.port, method: req.method, path: (req.originalUrl || req.url).split('?', 1)[0], headers, agent: false,
            }, response => {
                const forwarded: Record<string, string> = { 'cache-control': 'no-store' };
                for (const name of ['content-type', 'content-length', 'retry-after']) {
                    const value = response.headers[name];
                    if (typeof value === 'string') {
                        forwarded[name] = value;
                    }
                }
                const declaredResponse = Number(response.headers['content-length']);
                if (Number.isFinite(declaredResponse) && declaredResponse > QAAP_HANDOFF_MAX_BODY_BYTES) {
                    response.destroy();
                    this.sendError(res, new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/tooLarge', 'The transfer is larger than the limit.')));
                    resolve();
                    return;
                }
                res.writeHead(response.statusCode ?? 502, forwarded);
                response.pipe(this.byteLimit()).on('error', () => res.destroy()).pipe(res);
                response.once('end', () => resolve());
                response.once('error', () => resolve());
            });
            const timer = setTimeout(() => upstream.destroy(new Error('Tenant backend did not answer in time.')), TRANSFER_TIMEOUT_MS);
            upstream.once('close', () => clearTimeout(timer));
            res.once('close', () => {
                if (!res.writableFinished) {
                    upstream.destroy();
                }
                resolve();
            });
            upstream.once('error', error => {
                clearTimeout(timer);
                if (!res.headersSent) {
                    console.warn('[qaap-handoff] tenant transfer failed', error.message);
                    res.status(502).json({
                        error: 'cloud_unreachable',
                        message: nls.localize('theia/qaap/handoff/tenantUnreachable', 'Your cloud workspace did not answer. Try again.'),
                    });
                } else {
                    res.destroy();
                }
                resolve();
            });
            if (parsedJson) {
                upstream.end(parsedJson);
            } else if (req.method === 'GET') {
                upstream.end();
            } else {
                req.pipe(this.byteLimit(limit)).on('error', () => upstream.destroy(new Error('Request body too large.'))).pipe(upstream);
            }
        });
    }

    // -----------------------------------------------------------------------------------------------------------
    // Move to a device (`doc/qaap-move-to-device-handoff.md`), control plane side
    // -----------------------------------------------------------------------------------------------------------

    /**
     * The desktop's long poll: counts as presence (`lastSeenAt`) and answers with the requests queued for THIS device, or
     * with none after at most 25 s. The link token's own device id selects the mailbox; nothing in the request does.
     */
    protected async handleDeviceRequests(req: Request, res: Response): Promise<void> {
        const record = this.auth.resolveHandoffLinkToken(req);
        if (!record) {
            res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/linkRequired', 'Link this desktop app to Qaaq cloud first.') });
            return;
        }
        if (!this.links || !this.broker) {
            res.status(404).end();
            return;
        }
        if (!this.pollLimiter.tryTake(record.login.toLowerCase())) {
            res.set('Retry-After', '2').status(429).json({ error: 'busy', message: nls.localize('theia/qaap/handoff/tooMany', 'Too many transfers; wait a few seconds.') });
            return;
        }
        this.links.touchSeen(record.login, record.id);
        const wait = Math.min(Number(req.query.wait) || 0, QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS);
        // Remote control is negotiated per poll: the computer asks with `remote=1`, the control plane answers `remote: 1` only when it is on.
        const remote = req.query.remote === '1' && isQaapRemoteControlEnabled();
        this.broker.setCapable(record.login, record.id, remote);
        const controller = new AbortController();
        res.once('close', () => {
            if (!res.writableEnded) {
                controller.abort();
            }
        });
        const poll = await this.broker.take(record.login, record.id, wait, { remote, signal: controller.signal });
        this.links.touchSeen(record.login, record.id);
        if (res.destroyed || res.writableEnded) {
            // The desktop hung up while it waited: what was just handed over goes back for its next poll.
            this.broker.enqueue(record.login, record.id, poll.requests);
            return;
        }
        res.json(remote ? { requests: poll.requests, remote: 1, commands: poll.commands, watch: poll.watch } : { requests: poll.requests });
    }

    /**
     * "Move to <device>" from the phone: the owner's browser session only (a bearer token never), same-site JSON, and only
     * to one of the owner's own devices that is online. The tenant checks and marks the whole family; the requests it
     * returns go to the device's mailbox.
     */
    protected async handleSendToDevice(req: Request, res: Response): Promise<void> {
        if (this.auth.hasAnyBearerToken(req)) {
            res.status(403).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/sessionOnly', 'Only your signed-in browser can do this.') });
            return;
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin') {
            res.status(403).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/sameSiteOnly', 'Cross-site request refused.') });
            return;
        }
        if (!req.is('application/json')) {
            res.status(415).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/jsonOnly', 'Send this request as JSON.') });
            return;
        }
        const session = this.auth.resolveGithubSession(req);
        if (!session) {
            res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/signInFirst', 'Sign in first.') });
            return;
        }
        const login = session.stored.user.login;
        if (!this.links || !this.broker) {
            res.status(404).end();
            return;
        }
        if (!this.sendLimiter.tryTake(login.toLowerCase())) {
            res.set('Retry-After', '6').status(429).json({ error: 'busy', message: nls.localize('theia/qaap/handoff/tooMany', 'Too many transfers; wait a few seconds.') });
            return;
        }
        const body = await this.readJsonBody(req, SEND_TO_DEVICE_BODY_BYTES) as { deviceId?: unknown; start?: unknown };
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
        // The first message of a task started on the computer rides along; the tenant validates it.
        const start = body.start !== undefined ? { start: body.start } : {};
        const owned = this.links.list(login).find(device => device.id === deviceId);
        if (!owned) {
            // Someone else's device reads the same as a missing one.
            throw new QaapHandoffError('device_not_found', nls.localize('theia/qaap/handoff/deviceNotFound', 'That computer is not linked to your account.'));
        }
        if (!owned.online) {
            throw new QaapHandoffError('device_offline', nls.localize('theia/qaap/handoff/deviceOffline', '{0} is not online right now.', owned.deviceName));
        }
        const id = req.params.id as string ?? '';
        let result: { conversationIds: readonly string[]; requests: Array<import('@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol').QaapHandoffDeviceRequest> };
        if (this.isForwardingControlPlane()) {
            const root = this.auth.userWorkspaceRoot({ kind: 'authenticated', userLogin: login, session: session.stored, sessionId: session.sessionId }) ?? resolveUserReposRoot(resolveQaapReposRoot(), login);
            const answer = await this.callTenant(login, session.stored, root, `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(id)}/send-to-device`, { deviceId, ...start });
            if (answer.status !== 200) {
                res.status(answer.status).json(answer.json);
                return;
            }
            result = answer.json as typeof result;
        } else {
            const caller: QaapHandoffCaller = { kind: 'authenticated', userLogin: login, session: session.stored, sessionId: session.sessionId };
            result = await this.service.sendToDevice(caller, id, { deviceId, ...start }) as typeof result;
        }
        this.broker.enqueue(login, deviceId, result.requests);
        this.auth.logSecurityEvent('handoff_send_to_device', { userLogin: login, deviceId, route: 'sendToDevice' });
        console.info(`[qaap-device-handoff] queued ${result.requests.length} request(s) for device ${deviceId.slice(0, 8)}`);
        res.json({ ok: true, deviceName: owned.deviceName, conversationIds: result.conversationIds });
    }

    protected async requireCloudPlan(login: string): Promise<void> {
        if (this.billing && !await this.billing.hasCloudAccess(login)) {
            throw new QaapHandoffError('plan_required', nls.localize('theia/qaap/handoff/planRequired', 'Qaaq cloud needs a plan. Choose one on qaaq.dev, then try again.'));
        }
    }

    /** One small JSON POST to the login's tenant backend with the control plane's assertion (purpose `handoff`). */
    protected async callTenant(login: string, session: { readonly accessToken: string; readonly user: { readonly provider?: string } },
        root: string, tenantPath: string, body: object): Promise<{ status: number; json: unknown }> {
        await this.requireCloudPlan(login);
        const docker = this.docker!;
        this.activity?.touch(login, 'user');
        const target = await docker.ensureTenantBackend(login, root);
        const assertion = createQaapTenantBackendAssertion({
            tenantLogin: login, user: session.user as never, githubAccessToken: session.accessToken, purpose: 'handoff',
            planId: await this.billing?.planToSign(login),
        }, docker.getTenantBackendAssertionSecret(login));
        const payload = Buffer.from(JSON.stringify(body), 'utf8');
        return new Promise((resolve, reject) => {
            const upstream = http.request({
                host: target.host, port: target.port, method: 'POST', path: tenantPath, agent: false,
                headers: {
                    host: `${target.host}:${target.port}`, accept: 'application/json', 'content-type': 'application/json',
                    'content-length': String(payload.length), [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: assertion,
                },
            }, response => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > MAX_TENANT_ANSWER_BYTES) {
                        // Tenant code answers this: it must not fill the memory of the control plane every user shares.
                        upstream.destroy(new Error('Tenant answer too large.'));
                        reject(new QaapHandoffError('cloud_unreachable', nls.localize('theia/qaap/handoff/tenantUnreachable', 'Your cloud workspace did not answer. Try again.')));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', () => {
                    try {
                        resolve({ status: response.statusCode ?? 502, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
                    } catch {
                        resolve({ status: 502, json: { error: 'cloud_unreachable' } });
                    }
                });
                response.once('error', reject);
            });
            const timer = setTimeout(() => upstream.destroy(new Error('Tenant backend did not answer in time.')), 2 * 60_000);
            upstream.once('close', () => {
                clearTimeout(timer);
                // Closed with neither an answer nor an error (an upgrade reply): never leave the phone's request hanging.
                reject(new Error('Tenant backend closed the connection.'));
            });
            upstream.on('error', reject);
            upstream.end(payload);
        });
    }

    /**
     * "Send a follow-up" or "Stop" from the phone, or a watch (`doc/qaap-remote-live-control.md` §2.1, §3.2). The owner's browser
     * session only, same origin, JSON. The tenant answers only which computer may be controlled and at which epoch; the command is
     * built here from the browser's body, so nothing the tenant returns can change it. A command is held up to 20 s for the
     * computer's answer.
     */
    protected async handleRemoteCommand(req: Request, res: Response): Promise<void> {
        if (this.auth.hasAnyBearerToken(req)) {
            res.status(403).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/sessionOnly', 'Only your signed-in browser can do this.') });
            return;
        }
        if (!this.isSameOriginRequest(req)) {
            res.status(403).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/sameSiteOnly', 'Cross-site request refused.') });
            return;
        }
        if (!req.is('application/json')) {
            res.status(415).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/jsonOnly', 'Send this request as JSON.') });
            return;
        }
        const session = this.auth.resolveGithubSession(req);
        if (!session) {
            res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/signInFirst', 'Sign in first.') });
            return;
        }
        const login = session.stored.user.login;
        if (!this.links || !this.broker) {
            res.status(404).end();
            return;
        }
        const id = req.params.id as string ?? '';
        const body = await this.readJsonBody(req, QAAP_REMOTE_MESSAGE_MAX_BODY_BYTES);
        const limiter = isRecord(body) && body.kind === 'watch' ? this.watchLimiter : this.commandLimiter;
        if (!limiter.tryTake(login.toLowerCase())) {
            res.set('Retry-After', '3').status(429).json({ error: 'busy', message: nls.localize('theia/qaap/handoff/tooMany', 'Too many transfers; wait a few seconds.') });
            return;
        }
        if (!CONVERSATION_ID.test(id) || !isQaapRemoteCommandRequest(body)) {
            res.status(400).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/remoteBadRequest', 'That message cannot be sent.') });
            return;
        }
        if (body.kind === 'message' && qaapRemoteCommandBodyBytes(body.commandId, body.message ?? '') > QAAP_REMOTE_MESSAGE_MAX_BODY_BYTES) {
            res.status(413).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/remoteTooLong', 'That message is too long to send to a computer.') });
            return;
        }
        // The tenant's answer is read for two fields only; the command below never takes anything from it.
        let granted: { deviceId: string; epoch: number };
        if (this.isForwardingControlPlane()) {
            const root = this.auth.userWorkspaceRoot({ kind: 'authenticated', userLogin: login, session: session.stored, sessionId: session.sessionId }) ?? resolveUserReposRoot(resolveQaapReposRoot(), login);
            const answer = await this.callTenant(login, session.stored, root, qaapRemoteAuthorizePath(id), {});
            if (answer.status !== 200) {
                res.status(answer.status).json(answer.json);
                return;
            }
            const granted0 = answer.json;
            if (!isRecord(granted0) || typeof granted0.deviceId !== 'string' || !Number.isSafeInteger(granted0.epoch)) {
                throw new QaapHandoffError('cloud_unreachable', nls.localize('theia/qaap/handoff/tenantUnreachable', 'Your cloud workspace did not answer. Try again.'));
            }
            granted = { deviceId: granted0.deviceId, epoch: granted0.epoch as number };
        } else {
            const caller: QaapHandoffCaller = { kind: 'authenticated', userLogin: login, session: session.stored, sessionId: session.sessionId };
            granted = this.remoteService.authorizeRemote(caller, id);
        }
        const { deviceId, epoch } = granted;
        // Someone else's device reads the same as a missing one.
        const owned = this.links.list(login).find(device => device.id === deviceId);
        if (!owned) {
            throw new QaapHandoffError('device_not_found', nls.localize('theia/qaap/handoff/deviceNotFound', 'That computer is not linked to your account.'));
        }
        if (!owned.online) {
            throw new QaapHandoffError('device_offline', nls.localize('theia/qaap/handoff/deviceOffline', '{0} is not online right now.', owned.deviceName));
        }
        if (!this.broker.isCapable(login, deviceId)) {
            throw new QaapHandoffError('device_outdated', nls.localize('theia/qaap/handoff/remoteOutdated', '{0} runs an older Qaaq and cannot take remote messages. Update Qaaq there.', owned.deviceName));
        }
        if (body.kind === 'watch') {
            this.broker.setWatch(login, deviceId, { conversationId: id, epoch });
            res.status(204).end();
            return;
        }
        this.auth.logSecurityEvent('handoff_remote_command', { userLogin: login, deviceId, conversationId: id, kind: body.kind, commandId: body.commandId });
        // A phone that hangs up leaves the command: withdrawn if the computer has not taken it, kept if it has.
        const controller = new AbortController();
        res.once('close', () => {
            if (!res.writableEnded) {
                controller.abort();
            }
        });
        const command: QaapRemoteSubmission = body.kind === 'message'
            ? { id: body.commandId, conversationId: id, epoch, kind: 'message', message: body.message }
            : { id: body.commandId, conversationId: id, epoch, kind: 'stop' };
        try {
            this.sendRemoteOutcome(res, await this.broker.submit(login, deviceId, command, controller.signal));
        } catch (error) {
            if (error instanceof QaapHandoffError && error.code === 'busy') {
                res.set('Retry-After', '3').status(429).json({ error: 'busy', message: error.message });
                return;
            }
            throw error;
        }
    }

    /** The answer to the phone: settled (200), refused with its reason (200), held without an answer (202), never delivered (409). */
    protected sendRemoteOutcome(res: Response, result: QaapRemoteSubmitResult): void {
        if (res.destroyed) {
            // The phone hung up while the command was held: nobody is left to answer.
            return;
        }
        if (result === 'undelivered') {
            res.status(409).json({ error: 'device_offline', message: nls.localize('theia/qaap/handoff/remoteNotDelivered', 'The computer did not take it. Your text is still here.') });
        } else if (result === 'unconfirmed') {
            res.status(202).json({ outcome: 'unconfirmed' });
        } else if (result.outcome === 'refused') {
            res.status(200).json({ outcome: 'refused', reason: result.reason });
        } else {
            res.status(200).json({ outcome: result.outcome });
        }
    }

    /**
     * The computer's answers to the commands it took (`doc/qaap-remote-live-control.md` §2.2). Served by the control plane itself,
     * never forwarded: only the link token's own device can settle its commands.
     */
    protected async handleDeviceResults(req: Request, res: Response): Promise<void> {
        const record = this.auth.resolveHandoffLinkToken(req);
        if (!record) {
            res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/linkRequired', 'Link this desktop app to Qaaq cloud first.') });
            return;
        }
        if (!this.broker) {
            res.status(404).end();
            return;
        }
        if (!req.is('application/json')) {
            res.status(415).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/jsonOnly', 'Send this request as JSON.') });
            return;
        }
        const body = await this.readJsonBody(req);
        if (!isQaapRemoteDeviceResultsRequest(body)) {
            res.status(400).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/badJson', 'Unexpected request format.') });
            return;
        }
        this.broker.settle(record.login, record.id, body.results);
        res.status(204).end();
    }

    /**
     * Same origin as the browser's page: `Sec-Fetch-Site: same-origin`, or, without that header, an `Origin` equal to this
     * instance's public origin. Neither is refused, and so is any other site.
     */
    protected isSameOriginRequest(req: Request): boolean {
        const fetchSite = req.headers['sec-fetch-site'];
        if (typeof fetchSite === 'string') {
            return fetchSite === 'same-origin';
        }
        const origin = req.headers.origin;
        return typeof origin === 'string' && origin === resolveQaapPublicOrigin(req);
    }

    /**
     * An armed heartbeat tells the cloud it may take over once `ttlMs` lapses: the tenant has to be running then, so the
     * control plane keeps it awake until `armedUntil` plus {@link ARMED_TENANT_GRACE_MS} (the tenant is idle once the
     * laptop sleeps, and nothing else would hold it).
     */
    protected protectArmedTenant(login: string, route: QaapHandoffRoute, req: Request): void {
        const body = this.isBodyConsumed(req) ? req.body as { armed?: unknown; ttlMs?: unknown } | undefined : undefined;
        if (route === 'heartbeat' && body?.armed === true) {
            const ttl = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? Math.min(QAAP_HANDOFF_MAX_ARMED_TTL_MS, Math.max(0, body.ttlMs)) : QAAP_HANDOFF_MAX_ARMED_TTL_MS;
            this.activity?.protect(login, ttl + ARMED_TENANT_GRACE_MS, 'user');
        }
    }

    /** A pass-through that fails once more than {@link QAAP_HANDOFF_MAX_BODY_BYTES} went through. */
    protected byteLimit(limit = QAAP_HANDOFF_MAX_BODY_BYTES): Transform {
        let seen = 0;
        return new Transform({
            transform(chunk: Buffer, _encoding, callback): void {
                seen += chunk.length;
                if (seen > limit) {
                    callback(new Error('Handoff body too large.'));
                    return;
                }
                callback(undefined, chunk);
            },
        });
    }
}
