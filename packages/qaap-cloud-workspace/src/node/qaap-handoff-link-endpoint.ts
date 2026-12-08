// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type * as http from 'http';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { json, urlencoded } from 'body-parser';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_GITHUB_OAUTH_START_PATH } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    QAAP_HANDOFF_API_PATH,
    QAAP_HANDOFF_APPROVE_PATH,
    QAAP_HANDOFF_DENY_PATH,
    QAAP_HANDOFF_DEVICES_PATH,
    QAAP_HANDOFF_LINK_PATH,
    QAAP_HANDOFF_LINK_START_PATH,
    QAAP_HANDOFF_LINK_TOKEN_PATH,
    QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN,
    QAAP_HANDOFF_PAGE_PATH,
    QAAP_HANDOFF_WHOAMI_PATH,
    isQaapCloudHandoffEnabled,
    normalizeQaapHandoffUserCode,
    type QaapHandoffLinkStartResponse,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapFrameCheckRateLimiter } from '@theia/qaap-shared-core/lib/node/qaap-frame-check-guard';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { resolveQaapPublicOrigin } from '@theia/qaap-shared-core/lib/node/qaap-github-oauth-config';
import { QaapHandoffLinkPage, type QaapHandoffLinkPageView } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-page';
import { QaapHandoffLinkStore } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-store';
import { QaapSecurityLogRateLimiter } from './qaap-security-log-rate-limiter';

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cloud side of linking a desktop app to a Qaaq account (`doc/qaap-cloud-handoff.md`), an RFC 8628 style device flow:
 *
 * - `POST /qaap/api/handoff/link/start` and `/link/token`: unauthenticated, called by the desktop (start limited to
 *   10/min per client address; token polling limited per device code by its interval, in the store).
 * - `GET /qaap/handoff/link`: the page where the signed-in user types the code; a signed-out visitor goes through the
 *   GitHub sign-in and comes back. `POST …/approve` and `…/deny` bind the code to the session's login.
 * - `GET /qaap/api/handoff/whoami` and `DELETE /qaap/api/handoff/link`: the desktop's link token only.
 * - `GET /qaap/api/handoff/devices` and `DELETE …/devices/:id`: the owner's browser session only.
 *
 * Everything answers 404 while `QAAP_CLOUD_HANDOFF` is off, in a tenant backend (these are control-plane paths, see
 * `isControlPlanePath`) and in the local desktop runtime, which is the client of this flow, not its server.
 */
@injectable()
export class QaapHandoffLinkEndpoint implements BackendApplicationContribution {

    @inject(QaapHandoffLinkStore)
    protected readonly store: QaapHandoffLinkStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapHandoffLinkPage)
    protected readonly page: QaapHandoffLinkPage;

    @inject(QaapSecurityLogRateLimiter)
    protected readonly clients: QaapSecurityLogRateLimiter;

    /** 10 starts per minute per client address. */
    protected readonly startLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** 10 approve/deny attempts per minute per browser session. */
    protected readonly decisionLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);

    configure(app: Application): void {
        const gate = (req: Request, res: Response, next: NextFunction): void => {
            if (!this.isServed()) {
                res.status(404).end();
                return;
            }
            next();
        };
        app.use(QAAP_HANDOFF_API_PATH, gate, json({ limit: '4kb' }));
        app.use(QAAP_HANDOFF_PAGE_PATH, gate, urlencoded({ extended: false, limit: '4kb' }));
        app.post(QAAP_HANDOFF_LINK_START_PATH, (req, res) => this.handleStart(req, res));
        app.post(QAAP_HANDOFF_LINK_TOKEN_PATH, (req, res) => this.handleToken(req, res));
        app.get(QAAP_HANDOFF_WHOAMI_PATH, (req, res) => this.handleWhoami(req, res));
        app.delete(QAAP_HANDOFF_LINK_PATH, (req, res) => this.handleUnlink(req, res));
        app.get(QAAP_HANDOFF_DEVICES_PATH, (req, res) => this.handleListDevices(req, res));
        app.delete(`${QAAP_HANDOFF_DEVICES_PATH}/:id`, (req, res) => this.handleRevokeDevice(req, res));
        app.get(QAAP_HANDOFF_PAGE_PATH, (req, res) => this.handlePage(req, res));
        app.post(QAAP_HANDOFF_APPROVE_PATH, (req, res) => this.handleDecision(req, res, 'approve'));
        app.post(QAAP_HANDOFF_DENY_PATH, (req, res) => this.handleDecision(req, res, 'deny'));
    }

    protected isServed(env: NodeJS.ProcessEnv = process.env): boolean {
        if (!isQaapCloudHandoffEnabled(env) || isQaapTenantBackendMode(env)) {
            return false;
        }
        return !(isQaapDesktopRuntime(env) && !isQaapHostedEnvironment(env));
    }

    protected handleStart(req: Request, res: Response): void {
        if (!this.startLimiter.tryTake(this.clients.clientKey(req as unknown as http.IncomingMessage))) {
            res.set('Retry-After', '6').status(429).json({ error: 'slow_down' });
            return;
        }
        const body = (req.body ?? {}) as { deviceName?: unknown };
        const started = this.store.start(body.deviceName);
        const verificationUri = `${resolveQaapPublicOrigin(req)}${QAAP_HANDOFF_PAGE_PATH}`;
        const response: QaapHandoffLinkStartResponse = {
            deviceCode: started.deviceCode,
            userCode: started.userCode,
            verificationUri,
            verificationUriComplete: `${verificationUri}?code=${encodeURIComponent(started.userCode)}`,
            expiresIn: started.expiresIn,
            interval: started.interval,
        };
        this.auth.logSecurityEvent('link_started', { linkId: started.id, client: this.clients.clientKey(req as unknown as http.IncomingMessage) });
        res.set('Cache-Control', 'no-store').json(response);
    }

    protected handleToken(req: Request, res: Response): void {
        const body = (req.body ?? {}) as { deviceCode?: unknown };
        const outcome = this.store.poll(body.deviceCode);
        res.set('Cache-Control', 'no-store');
        if (outcome.kind === 'error') {
            res.status(400).json({ error: outcome.error });
            return;
        }
        this.auth.logSecurityEvent('link_token_issued', { userLogin: outcome.record.login, deviceId: outcome.record.id, deviceName: outcome.record.deviceName });
        res.json({ accessToken: outcome.token, tokenType: 'Bearer', login: outcome.record.login, deviceName: outcome.record.deviceName });
    }

    protected handleWhoami(req: Request, res: Response): void {
        const record = this.auth.resolveHandoffLinkToken(req);
        if (!record) {
            res.status(401).json({ error: 'Link token required.' });
            return;
        }
        res.set('Cache-Control', 'no-store').json({ login: record.login, deviceName: record.deviceName, deviceId: record.id });
    }

    protected handleUnlink(req: Request, res: Response): void {
        const record = this.auth.resolveHandoffLinkToken(req);
        const header = req.headers.authorization;
        const token = typeof header === 'string' ? header.trim().replace(/^Bearer\s+/i, '') : undefined;
        if (!record || !token || !this.store.revokeToken(token)) {
            res.status(401).json({ error: 'Link token required.' });
            return;
        }
        this.auth.logSecurityEvent('link_revoked', { userLogin: record.login, deviceId: record.id, by: 'device' });
        res.status(204).end();
    }

    protected handleListDevices(req: Request, res: Response): void {
        const login = this.requireBrowserSession(req, res);
        if (login) {
            res.set('Cache-Control', 'no-store').json({ devices: this.store.list(login), max: QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN });
        }
    }

    protected handleRevokeDevice(req: Request, res: Response): void {
        const login = this.requireBrowserSession(req, res);
        if (!login) {
            return;
        }
        const id = req.params.id;
        if (!DEVICE_ID_PATTERN.test(id ?? '') || !this.store.revoke(login, id)) {
            res.status(404).json({ error: 'Unknown device.' });
            return;
        }
        this.auth.logSecurityEvent('link_revoked', { userLogin: login, deviceId: id, by: 'session' });
        res.status(204).end();
    }

    protected handlePage(req: Request, res: Response): void {
        const login = this.auth.resolveGithubSession(req)?.stored.user.login;
        const rawCode = typeof req.query.code === 'string' ? req.query.code : undefined;
        const code = normalizeQaapHandoffUserCode(rawCode);
        if (!login) {
            const returnTo = code ? `${QAAP_HANDOFF_PAGE_PATH}?code=${code}` : QAAP_HANDOFF_PAGE_PATH;
            res.set('Cache-Control', 'no-store').redirect(302, `${QAAP_GITHUB_OAUTH_START_PATH}?return_to=${encodeURIComponent(returnTo)}`);
            return;
        }
        if (!code) {
            this.sendPage(res, 200, {
                kind: 'enter-code', login, code: rawCode?.slice(0, 9),
                error: rawCode ? 'That code is not valid. Check it in the desktop app and try again.' : undefined,
            });
            return;
        }
        const pending = this.store.findPending(code);
        if (!pending || pending.status !== 'pending') {
            this.sendPage(res, 404, { kind: 'enter-code', login, code, error: 'That code has expired or was already used. Start again from the desktop app.' });
            return;
        }
        this.sendPage(res, 200, { kind: 'confirm', login, code, deviceName: pending.deviceName });
    }

    protected handleDecision(req: Request, res: Response, decision: 'approve' | 'deny'): void {
        const session = this.auth.resolveGithubSession(req);
        if (!session) {
            this.sendPage(res, 401, { kind: 'result', tone: 'warn', title: 'Sign in first', detail: 'Open the link from the desktop app again and sign in to Qaaq.' });
            return;
        }
        if (!this.isSameOriginRequest(req)) {
            this.auth.logSecurityEvent('link_cross_site_refused', { userLogin: session.stored.user.login, decision });
            this.sendPage(res, 403, { kind: 'result', tone: 'warn', title: 'Request refused', detail: 'This request did not come from the Qaaq link page.' });
            return;
        }
        if (!this.decisionLimiter.tryTake(session.sessionId)) {
            this.sendPage(res, 429, { kind: 'result', tone: 'warn', title: 'Too many attempts', detail: 'Wait a minute and try again.' });
            return;
        }
        const login = session.stored.user.login;
        const code = normalizeQaapHandoffUserCode((req.body as { code?: unknown } | undefined)?.code);
        const pending = code ? this.store.findPending(code) : undefined;
        const result = code ? (decision === 'approve' ? this.store.approve(code, login) : this.store.deny(code, login)) : 'not-found';
        if (result === 'ok') {
            this.auth.logSecurityEvent(decision === 'approve' ? 'link_approved' : 'link_denied', { userLogin: login, linkId: pending?.id, deviceName: pending?.deviceName });
            this.sendPage(res, 200, decision === 'approve'
                ? { kind: 'result', tone: 'ok', title: 'Desktop linked', detail: 'Return to the Qaap desktop app; it finishes linking in a few seconds. You can close this tab.' }
                : { kind: 'result', tone: 'warn', title: 'Link denied', detail: 'The desktop app was not linked. You can close this tab.' });
            return;
        }
        if (result === 'device-limit') {
            this.sendPage(res, 409, {
                kind: 'result', tone: 'warn', title: 'Too many linked devices',
                detail: `You can link at most ${QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN} devices. Unlink one first, then start again from the desktop app.`,
            });
            return;
        }
        this.sendPage(res, result === 'already-decided' ? 409 : 404, {
            kind: 'result', tone: 'warn', title: 'Code not valid',
            detail: 'That code has expired or was already used. Start again from the desktop app.',
        });
    }

    /**
     * CSRF bar of the approve/deny form posts (the session cookie is `SameSite=Lax`, so a cross-site form post does
     * not carry it anyway): `Sec-Fetch-Site` must be `same-origin` when the browser sends it; otherwise `Origin`, or
     * failing that `Referer`, must be this instance's public origin. A request with none of the three is refused.
     */
    protected isSameOriginRequest(req: Request): boolean {
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined) {
            return fetchSite === 'same-origin';
        }
        const expected = resolveQaapPublicOrigin(req);
        const origin = req.headers.origin;
        if (typeof origin === 'string' && origin !== 'null') {
            return origin === expected;
        }
        const referer = req.headers.referer;
        if (typeof referer === 'string') {
            try {
                return new URL(referer).origin === expected;
            } catch {
                return false;
            }
        }
        return false;
    }

    /** Session-only management routes: bearer tokens of any kind are refused, and mutations must be same-site JSON calls. */
    protected requireBrowserSession(req: Request, res: Response): string | undefined {
        if (this.auth.hasAnyBearerToken(req)) {
            res.status(403).json({ error: 'Tokens cannot manage linked devices; sign in with the browser.' });
            return undefined;
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (req.method !== 'GET' && fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            res.status(403).json({ error: 'Cross-site request refused.' });
            return undefined;
        }
        const session = this.auth.resolveGithubSession(req);
        if (!session) {
            res.status(401).json({ error: 'Sign in first.' });
            return undefined;
        }
        return session.stored.user.login;
    }

    protected sendPage(res: Response, status: number, view: QaapHandoffLinkPageView): void {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'same-origin');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', this.page.contentSecurityPolicy);
        res.status(status).type('html').send(this.page.render(view));
    }
}
