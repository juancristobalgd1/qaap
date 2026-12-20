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
    QAAP_HANDOFF_MAX_ARMED_TTL_MS,
    QAAP_HANDOFF_MAX_BODY_BYTES,
    QAAP_HANDOFF_MIRROR_PATH,
    type QaapHandoffErrorCode,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { resolveQaapReposRoot, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapFrameCheckRateLimiter } from '@theia/qaap-shared-core/lib/node/qaap-frame-check-guard';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { decodeQaapHandoffFrame, encodeQaapHandoffFrame, readQaapHandoffBody } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapHandoffConversationService, type QaapHandoffCaller } from './qaap-handoff-conversation-service';

type QaapHandoffRoute = 'import' | 'export' | 'lease' | 'heartbeat' | 'mirror' | 'activate';

/** Imports and exports running at once per login (each holds up to ~116 MB in memory). */
const MAX_CONCURRENT_TRANSFERS = 2;

/**
 * How long past an armed heartbeat's `armedUntil` the control plane keeps the tenant awake (the 10 s armed sweep plus a
 * cold promotion), so a sleeping laptop's mirror can still be promoted.
 */
const ARMED_TENANT_GRACE_MS = 60_000;

/** Upper bound for one transfer (a cold tenant start, a clone and a 100 MB bundle on a slow link). */
const TRANSFER_TIMEOUT_MS = 10 * 60_000;

const STATUS_BY_CODE: Readonly<Record<QaapHandoffErrorCode, number>> = {
    bad_request: 400,
    not_linked: 401,
    not_found: 404,
    not_owner: 404,
    stale_epoch: 409,
    busy: 409,
    already_in_cloud: 409,
    conflict: 409,
    cloud_sign_in_required: 409,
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

    @inject(QaapTenantActivityTracker) @optional()
    protected readonly activity: QaapTenantActivityTracker | undefined;

    /** Imports and exports per login: 10 per minute (each can carry 100 MB). */
    protected readonly transferLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** Mirrors per login: the same 10 per minute as imports, in their own bucket so a mirror never starves a real move. */
    protected readonly mirrorLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** Imports and exports running now, per login (a tenant backend serves one login). */
    protected readonly activeTransfers = new Map<string, number>();

    configure(app: Application): void {
        app.post(QAAP_HANDOFF_IMPORT_PATH, (req, res) => this.handle(req, res, 'import'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/export`, (req, res) => this.handle(req, res, 'export'));
        app.get(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/lease`, (req, res) => this.handle(req, res, 'lease'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/heartbeat`, (req, res) => this.handle(req, res, 'heartbeat'));
        app.post(QAAP_HANDOFF_MIRROR_PATH, (req, res) => this.handle(req, res, 'mirror'));
        app.post(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/:id/activate`, (req, res) => this.handle(req, res, 'activate'));
    }

    /** The backend is shutting down: the sweeps stop with it. */
    onStop(): void {
        this.service.stop();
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
            if (this.isForwardingControlPlane()) {
                await this.forward(req, res, route);
                return;
            }
            let caller: QaapHandoffCaller | undefined;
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
            }
            if (!caller) {
                res.status(401).json({ error: 'not_linked', message: nls.localize('theia/qaap/handoff/linkRequired', 'Link this desktop app to Qaaq cloud first.') });
                return;
            }
            await this.serve(req, res, route, caller);
        } catch (error) {
            this.sendError(res, error);
        }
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

    protected async serve(req: Request, res: Response, route: QaapHandoffRoute, caller: QaapHandoffCaller): Promise<void> {
        const id = req.params.id ?? '';
        if ((route === 'export' || route === 'heartbeat' || route === 'activate') && !req.is('application/json')) {
            res.status(415).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/jsonOnly', 'Send this request as JSON.') });
            return;
        }
        const release = this.admitTransfer(res, caller.userLogin, route);
        if (!release) {
            return;
        }
        try {
            await this.serveAdmitted(req, res, route, caller, id);
        } finally {
            release();
        }
    }

    /**
     * Imports, exports and mirrors are rate limited (10/min each) and at most {@link MAX_CONCURRENT_TRANSFERS} run at once per login;
     * a refusal is answered here (429 `busy`) and `undefined` returned. The returned function ends the transfer.
     */
    protected admitTransfer(res: Response, login: string, route: QaapHandoffRoute): (() => void) | undefined {
        if (route !== 'import' && route !== 'export' && route !== 'mirror') {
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

    protected async serveAdmitted(req: Request, res: Response, route: QaapHandoffRoute, caller: QaapHandoffCaller, id: string): Promise<void> {
        if (route === 'import') {
            if (!req.is(QAAP_HANDOFF_FRAMING_CONTENT_TYPE)) {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badContentType', 'Unexpected request format.'));
            }
            const frame = decodeQaapHandoffFrame(await readQaapHandoffBody(req));
            const result = await this.service.importConversation(caller, frame.header, frame.bundle);
            res.status(result.replayed ? 200 : 201).json(result);
            return;
        }
        if (route === 'mirror') {
            if (!req.is(QAAP_HANDOFF_FRAMING_CONTENT_TYPE)) {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badContentType', 'Unexpected request format.'));
            }
            const frame = decodeQaapHandoffFrame(await readQaapHandoffBody(req));
            const result = await this.service.mirrorConversation(caller, frame.header, frame.bundle);
            res.status(result.replayed ? 200 : 201).json(result);
            return;
        }
        if (route === 'activate') {
            const result = await this.service.activate(caller, id, await this.readJsonBody(req));
            res.status(result.replayed ? 200 : 201).json(result);
            return;
        }
        if (route === 'export') {
            const frame = await this.service.exportConversation(caller, id, await this.readJsonBody(req));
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

    /** A small JSON body, already parsed by a global JSON parser or read here (at most 16 KB). */
    protected async readJsonBody(req: Request): Promise<unknown> {
        if ((req as Request & { _body?: boolean })._body) {
            return req.body;
        }
        const raw = await readQaapHandoffBody(req, 16 * 1024);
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
        const ctx: QaapGithubAuthContext = { kind: 'authenticated', userLogin: login, session, sessionId: `handoff-link:${record.id}` };
        const root = this.auth.userWorkspaceRoot(ctx) ?? resolveUserReposRoot(resolveQaapReposRoot(), login);
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > QAAP_HANDOFF_MAX_BODY_BYTES) {
            throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/tooLarge', 'The transfer is larger than the limit.'));
        }
        const endTransfer = this.admitTransfer(res, login, route);
        if (!endTransfer) {
            return;
        }
        res.once('close', endTransfer);
        const docker = this.docker!;
        this.activity?.touch(login, 'user');
        const release = this.activity?.beginOperation(login, `handoff:${route}:${Date.now()}`, 'user');
        res.once('close', () => release?.());
        this.protectArmedTenant(login, route, req);
        const target = await docker.ensureTenantBackend(login, root);
        const assertion = createQaapTenantBackendAssertion({
            tenantLogin: login, user: session.user, githubAccessToken: session.accessToken, purpose: 'handoff',
        }, docker.getTenantBackendAssertionSecret(login));
        this.auth.logSecurityEvent('handoff_forwarded', { userLogin: login, deviceId: record.id, route });
        const parsedJson = (req as Request & { _body?: boolean })._body ? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8') : undefined;
        const headers: Record<string, string> = {
            host: `${target.host}:${target.port}`,
            accept: 'application/json',
            [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: assertion,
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
                req.pipe(this.byteLimit()).on('error', () => upstream.destroy(new Error('Request body too large.'))).pipe(upstream);
            }
        });
    }

    /**
     * An armed heartbeat tells the cloud it may take over once `ttlMs` lapses: the tenant has to be running then, so the
     * control plane keeps it awake until `armedUntil` plus {@link ARMED_TENANT_GRACE_MS} (the tenant is idle once the
     * laptop sleeps, and nothing else would hold it).
     */
    protected protectArmedTenant(login: string, route: QaapHandoffRoute, req: Request): void {
        const body = (req as Request & { _body?: boolean })._body ? req.body as { armed?: unknown; ttlMs?: unknown } | undefined : undefined;
        if (route === 'heartbeat' && body?.armed === true) {
            const ttl = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? Math.min(QAAP_HANDOFF_MAX_ARMED_TTL_MS, Math.max(0, body.ttlMs)) : QAAP_HANDOFF_MAX_ARMED_TTL_MS;
            this.activity?.protect(login, ttl + ARMED_TENANT_GRACE_MS, 'user');
        }
    }

    /** A pass-through that fails once more than {@link QAAP_HANDOFF_MAX_BODY_BYTES} went through. */
    protected byteLimit(): Transform {
        let seen = 0;
        return new Transform({
            transform(chunk: Buffer, _encoding, callback): void {
                seen += chunk.length;
                if (seen > QAAP_HANDOFF_MAX_BODY_BYTES) {
                    callback(new Error('Handoff body too large.'));
                    return;
                }
                callback(undefined, chunk);
            },
        });
    }
}
