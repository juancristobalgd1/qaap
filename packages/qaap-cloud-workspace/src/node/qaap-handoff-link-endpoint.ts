// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type * as http from 'http';
import * as net from 'net';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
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
    QAAP_HANDOFF_CONFIRM_PATH,
    QAAP_HANDOFF_DENY_PATH,
    QAAP_HANDOFF_DEVICES_PATH,
    QAAP_HANDOFF_LINK_PATH,
    QAAP_HANDOFF_LINK_START_PATH,
    QAAP_HANDOFF_LINK_TOKEN_PATH,
    QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN,
    QAAP_HANDOFF_PAGE_DEVICES_PATH,
    QAAP_HANDOFF_PAGE_PATH,
    QAAP_HANDOFF_PAGE_REVOKE_ALL_PATH,
    QAAP_HANDOFF_WHOAMI_PATH,
    isQaapCloudHandoffEnabled,
    normalizeQaapHandoffUserCode,
    type QaapHandoffLinkStartResponse,
    type QaapHandoffDeviceSummary,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    isQaapHandoffConversationsPath,
    isQaapHandoffFeedbackPath,
    QAAP_HANDOFF_FEEDBACK_PATH,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { QAAP_FEEDBACK_BODY_LIMIT, parseQaapFeedbackRequest } from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { QaapFeedbackRateLimitError } from './qaap-feedback-store';
import { QaapFeedbackService } from './qaap-feedback-service';
import { QaapFrameCheckRateLimiter } from '@theia/qaap-shared-core/lib/node/qaap-frame-check-guard';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import type { QaapGithubStoredSession } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { resolveQaapPublicOrigin } from '@theia/qaap-shared-core/lib/node/qaap-github-oauth-config';
import { QaapHandoffDeviceBroker } from './qaap-handoff-device-broker';
import { QaapHandoffLinkPage, type QaapHandoffLinkPageView } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-page';
import { QaapHandoffLinkStore } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-store';
import { QaapSecurityLogRateLimiter } from './qaap-security-log-rate-limiter';

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cloud side of linking a desktop app to a Qaaq account (`doc/qaap-cloud-handoff.md`), an RFC 8628 style device flow:
 *
 * - `POST /qaap/api/handoff/link/start` and `/link/token`: unauthenticated, called by the desktop (start limited to
 *   10/min per client address; token polling limited per device code by its interval, in the store).
 * - `GET /qaap/handoff/link`: the page where the signed-in user types the code (never prefilled from the link) and
 *   manages linked devices; a signed-out visitor goes through the GitHub sign-in and comes back. `POST …/confirm` shows
 *   the confirmation step (age and start address of the flow); `POST …/approve` and `…/deny` bind the code to the
 *   session's login; `POST …/devices/:id/revoke` and `…/devices/revoke-all` unlink. All behind the decision limiter.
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

    /** A device that is unlinked loses what was queued for it and its waiting long poll. */
    @inject(QaapHandoffDeviceBroker) @optional()
    protected readonly broker: QaapHandoffDeviceBroker | undefined;

    @inject(QaapHandoffLinkPage)
    protected readonly page: QaapHandoffLinkPage;

    @inject(QaapFeedbackService)
    protected readonly feedback: QaapFeedbackService;

    @inject(QaapSecurityLogRateLimiter)
    protected readonly clients: QaapSecurityLogRateLimiter;

    /** 10 starts per minute per client address (IPv6: per /64). */
    protected readonly startLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);
    /** 10 page actions (code lookup, confirm, approve/deny, revoke) per minute per browser session. */
    protected readonly decisionLimiter = new QaapFrameCheckRateLimiter(10, 10 / 60, 10_000);

    configure(app: Application): void {
        const gate = (req: Request, res: Response, next: NextFunction): void => {
            if (!this.isServed()) {
                res.status(404).end();
                return;
            }
            next();
        };
        const parseJson = json({ limit: '4kb' });
        // Moving conversations (step 3) has its own endpoint, served in tenant backends too, with streamed bodies.
        const linkRoutesOnly = (handler: (req: Request, res: Response, next: NextFunction) => void) =>
            (req: Request, res: Response, next: NextFunction): void => isQaapHandoffConversationsPath(req.originalUrl) ? next() : handler(req, res, next);
        // Feedback has its own 16 kB JSON parser on its route; the 4 kB one here would refuse a full message.
        const parseLinkJson = (req: Request, res: Response, next: NextFunction): void =>
            isQaapHandoffFeedbackPath(req.originalUrl) ? next() : linkRoutesOnly(parseJson)(req, res, next);
        app.use(QAAP_HANDOFF_API_PATH, linkRoutesOnly(gate), parseLinkJson);
        app.use(QAAP_HANDOFF_PAGE_PATH, gate, urlencoded({ extended: false, limit: '4kb' }));
        app.post(QAAP_HANDOFF_LINK_START_PATH, (req, res) => this.handleStart(req, res));
        app.post(QAAP_HANDOFF_LINK_TOKEN_PATH, (req, res) => this.handleToken(req, res));
        app.get(QAAP_HANDOFF_WHOAMI_PATH, (req, res) => this.handleWhoami(req, res));
        app.post(QAAP_HANDOFF_FEEDBACK_PATH, json({ limit: QAAP_FEEDBACK_BODY_LIMIT }), QaapAsyncRoute.wrap('qaap-handoff-feedback', (req, res) => this.handleFeedback(req, res)));
        app.delete(QAAP_HANDOFF_LINK_PATH, (req, res) => this.handleUnlink(req, res));
        app.get(QAAP_HANDOFF_DEVICES_PATH, (req, res) => this.handleListDevices(req, res));
        app.delete(`${QAAP_HANDOFF_DEVICES_PATH}/:id`, (req, res) => this.handleRevokeDevice(req, res));
        app.get(QAAP_HANDOFF_PAGE_PATH, (req, res) => this.handlePage(req, res));
        app.post(QAAP_HANDOFF_CONFIRM_PATH, (req, res) => this.handleConfirm(req, res));
        app.post(QAAP_HANDOFF_APPROVE_PATH, (req, res) => this.handleDecision(req, res, 'approve'));
        app.post(QAAP_HANDOFF_DENY_PATH, (req, res) => this.handleDecision(req, res, 'deny'));
        app.post(QAAP_HANDOFF_PAGE_REVOKE_ALL_PATH, (req, res) => this.handlePageRevokeAll(req, res));
        app.post(`${QAAP_HANDOFF_PAGE_DEVICES_PATH}/:id/revoke`, (req, res) => this.handlePageRevoke(req, res));
    }

    protected isServed(env: NodeJS.ProcessEnv = process.env): boolean {
        if (!isQaapCloudHandoffEnabled(env) || isQaapTenantBackendMode(env)) {
            return false;
        }
        return !(isQaapDesktopRuntime(env) && !isQaapHostedEnvironment(env));
    }

    protected handleStart(req: Request, res: Response): void {
        const client = this.clientAddress(req);
        if (!this.startLimiter.tryTake(this.rateLimitKey(client))) {
            res.set('Retry-After', '6').status(429).json({ error: 'slow_down' });
            return;
        }
        const body = (req.body ?? {}) as { deviceName?: unknown };
        const started = this.store.start(body.deviceName, Date.now(), client);
        if (!started) {
            this.auth.logSecurityEvent('link_start_capacity', { client });
            res.set('Retry-After', '60').status(429).json({ error: 'slow_down' });
            return;
        }
        const verificationUri = `${resolveQaapPublicOrigin(req)}${QAAP_HANDOFF_PAGE_PATH}`;
        const response: QaapHandoffLinkStartResponse = {
            deviceCode: started.deviceCode,
            userCode: started.userCode,
            verificationUri,
            verificationUriComplete: `${verificationUri}?code=${encodeURIComponent(started.userCode)}`,
            expiresIn: started.expiresIn,
            interval: started.interval,
        };
        this.auth.logSecurityEvent('link_started', { linkId: started.id, client });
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

    /** The desktop's forwarded feedback: stored under the link's login, the same guard and 401 as whoami. */
    protected async handleFeedback(req: Request, res: Response): Promise<void> {
        res.set('Cache-Control', 'no-store');
        const record = this.auth.resolveHandoffLinkToken(req);
        if (!record) {
            res.status(401).json({ error: 'Link token required.' });
            return;
        }
        const parsed = parseQaapFeedbackRequest(req.body);
        if (!parsed.ok) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        try {
            res.status(201).json(this.feedback.submit(record.login, 'desktop', parsed.value));
        } catch (error) {
            if (error instanceof QaapFeedbackRateLimitError) {
                res.status(429).json({ error: 'rate_limited', message: error.message });
                return;
            }
            throw error;
        }
    }

    protected handleUnlink(req: Request, res: Response): void {
        const record = this.auth.resolveHandoffLinkToken(req);
        const header = req.headers.authorization;
        const token = typeof header === 'string' ? header.trim().replace(/^Bearer\s+/i, '') : undefined;
        if (!record || !token || !this.store.revokeToken(token)) {
            res.status(401).json({ error: 'Link token required.' });
            return;
        }
        this.broker?.forget(record.login, record.id);
        this.auth.logSecurityEvent('link_revoked', { userLogin: record.login, deviceId: record.id, by: 'device' });
        res.status(204).end();
    }

    protected handleListDevices(req: Request, res: Response): void {
        const login = this.requireBrowserSession(req, res);
        if (login) {
            res.set('Cache-Control', 'no-store').json({ devices: this.store.list(login).map(device => this.withRemoteControl(login, device)), max: QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN });
        }
    }

    /** The desktop's remote-control capability as its last poll reported it (absent until it has said so). */
    protected withRemoteControl(login: string, device: QaapHandoffDeviceSummary): QaapHandoffDeviceSummary {
        const remoteControl = this.broker?.capability(login, device.id);
        return remoteControl === undefined ? device : { ...device, remoteControl };
    }

    protected handleRevokeDevice(req: Request, res: Response): void {
        const login = this.requireBrowserSession(req, res);
        if (!login) {
            return;
        }
        const id = req.params.id as string;
        if (!DEVICE_ID_PATTERN.test(id ?? '') || !this.store.revoke(login, id)) {
            res.status(404).json({ error: 'Unknown device.' });
            return;
        }
        this.broker?.forget(login, id);
        this.auth.logSecurityEvent('link_revoked', { userLogin: login, deviceId: id, by: 'session' });
        res.status(204).end();
    }

    protected handlePage(req: Request, res: Response): void {
        const session = this.auth.resolveGithubSession(req);
        const rawCode = typeof req.query.code === 'string' ? req.query.code : undefined;
        const code = normalizeQaapHandoffUserCode(rawCode);
        if (!session) {
            const returnTo = code ? `${QAAP_HANDOFF_PAGE_PATH}?code=${code}` : QAAP_HANDOFF_PAGE_PATH;
            res.set('Cache-Control', 'no-store').redirect(302, `${QAAP_GITHUB_OAUTH_START_PATH}?return_to=${encodeURIComponent(returnTo)}`);
            return;
        }
        // The code in the link is never looked up nor prefilled (device-code phishing): it only turns on a hint to type
        // the code shown in the app. Still counted, so the page cannot be used to probe codes quickly.
        if (rawCode !== undefined && !this.decisionLimiter.tryTake(session.sessionId)) {
            this.sendTooMany(res);
            return;
        }
        this.sendEnterCode(res, 200, session.stored.user.login, { codeHinted: rawCode !== undefined });
    }

    /** The code the user typed → the confirmation step, with the age and start address of the flow. */
    protected handleConfirm(req: Request, res: Response): void {
        const session = this.requirePageSession(req, res, 'confirm');
        if (!session) {
            return;
        }
        const login = session.stored.user.login;
        const code = normalizeQaapHandoffUserCode((req.body as { code?: unknown } | undefined)?.code);
        if (!code) {
            this.sendEnterCode(res, 400, login, { error: L('thatCodeIsNotValid', 'That code is not valid. Check it in the desktop app and try again.') });
            return;
        }
        const pending = this.store.findPending(code);
        if (!pending || pending.status !== 'pending') {
            this.sendEnterCode(res, 404, login, { error: L('thatCodeHasExpiredOr', 'That code has expired or was already used. Start again from the desktop app.') });
            return;
        }
        const approverAddress = this.clientAddress(req);
        // Audit who opened which pending link (never the code itself): pairs with link_approved / link_denied.
        this.auth.logSecurityEvent('link_confirm_viewed', {
            userLogin: login, deviceName: pending.deviceName, startedFrom: pending.startedFrom, approverAddress,
        });
        this.sendPage(res, 200, {
            kind: 'confirm', login, code, deviceName: pending.deviceName, startedAt: pending.createdAt, now: Date.now(),
            startedFrom: pending.startedFrom, approverAddress,
        });
    }

    protected handleDecision(req: Request, res: Response, decision: 'approve' | 'deny'): void {
        const session = this.requirePageSession(req, res, decision);
        if (!session) {
            return;
        }
        const login = session.stored.user.login;
        const code = normalizeQaapHandoffUserCode((req.body as { code?: unknown } | undefined)?.code);
        const pending = code ? this.store.findPending(code) : undefined;
        const result = code ? (decision === 'approve' ? this.store.approve(code, login) : this.store.deny(code, login)) : 'not-found';
        if (result === 'ok') {
            this.auth.logSecurityEvent(decision === 'approve' ? 'link_approved' : 'link_denied', {
                userLogin: login, linkId: pending?.id, deviceName: pending?.deviceName, startedFrom: pending?.startedFrom, approvedFrom: this.clientAddress(req),
            });
            this.sendPage(res, 200, decision === 'approve'
                ? { kind: 'result', tone: 'ok', title: L('desktopLinked', 'Desktop linked'), detail: L('returnToTheQaapDesktop', 'Return to the Qaap desktop app; it finishes linking in a few seconds. You can close this tab.') }
                : { kind: 'result', tone: 'warn', title: L('linkDenied', 'Link denied'), detail: L('theDesktopAppWasNot', 'The desktop app was not linked. You can close this tab.') });
            return;
        }
        if (result === 'device-limit') {
            this.sendPage(res, 409, {
                kind: 'result', tone: 'warn', title: L('tooManyLinkedDevices', 'Too many linked devices'),
                detail: nls.localize('theia/qaap/handoff/page/deviceLimitDetail',
                    'You can link at most {0} devices. Unlink one first, then start again from the desktop app.', QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN),
            });
            return;
        }
        this.sendPage(res, result === 'already-decided' ? 409 : 404, {
            kind: 'result', tone: 'warn', title: L('codeNotValid', 'Code not valid'),
            detail: L('thatCodeHasExpiredOr', 'That code has expired or was already used. Start again from the desktop app.'),
        });
    }

    protected handlePageRevoke(req: Request, res: Response): void {
        const session = this.requirePageSession(req, res, 'revoke');
        if (!session) {
            return;
        }
        const login = session.stored.user.login;
        const id = req.params.id as string;
        if (!DEVICE_ID_PATTERN.test(id ?? '') || !this.store.revoke(login, id)) {
            this.sendEnterCode(res, 404, login, { notice: { tone: 'warn', text: L('thatDeviceWasAlreadyUnlinked', 'That device was already unlinked.') } });
            return;
        }
        this.broker?.forget(login, id);
        this.auth.logSecurityEvent('link_revoked', { userLogin: login, deviceId: id, by: 'session' });
        this.sendEnterCode(res, 200, login, { notice: { tone: 'ok', text: L('deviceUnlinked', 'Device unlinked.') } });
    }

    protected handlePageRevokeAll(req: Request, res: Response): void {
        const session = this.requirePageSession(req, res, 'revoke-all');
        if (!session) {
            return;
        }
        const login = session.stored.user.login;
        const count = this.store.revokeAllForLogin(login);
        this.broker?.forgetAll(login);
        if (count > 0) {
            this.auth.logSecurityEvent('link_revoked', { userLogin: login, count, by: 'session', reason: 'revoke_all' });
        }
        this.sendEnterCode(res, 200, login, { notice: { tone: 'ok', text: count ? 'All devices unlinked.' : 'No device was linked.' } });
    }

    /**
     * Session, same-origin and rate-limit bar of every form post of the page. Sends the refusal page itself and returns
     * `undefined` when the request may not proceed.
     */
    protected requirePageSession(req: Request, res: Response, action: string): { readonly stored: QaapGithubStoredSession; readonly sessionId: string } | undefined {
        const session = this.auth.resolveGithubSession(req);
        if (!session) {
            this.sendPage(res, 401, { kind: 'result', tone: 'warn', title: L('signInFirst', 'Sign in first'), detail: L('openTheLinkFromThe', 'Open the link from the desktop app again and sign in to Qaaq.') });
            return undefined;
        }
        if (!this.isSameOriginRequest(req)) {
            this.auth.logSecurityEvent('link_cross_site_refused', { userLogin: session.stored.user.login, action });
            this.sendPage(res, 403, { kind: 'result', tone: 'warn', title: L('requestRefused', 'Request refused'), detail: L('thisRequestDidNotCome', 'This request did not come from the Qaaq link page.') });
            return undefined;
        }
        if (!this.decisionLimiter.tryTake(session.sessionId)) {
            this.sendTooMany(res);
            return undefined;
        }
        return session;
    }

    protected sendEnterCode(res: Response, status: number, login: string,
        extra: { readonly codeHinted?: boolean; readonly error?: string; readonly notice?: { readonly text: string; readonly tone: 'ok' | 'warn' } }): void {
        this.sendPage(res, status, { kind: 'enter-code', login, devices: this.store.list(login), now: Date.now(), ...extra });
    }

    protected sendTooMany(res: Response): void {
        res.setHeader('Retry-After', '60');
        this.sendPage(res, 429, { kind: 'result', tone: 'warn', title: L('tooManyAttempts', 'Too many attempts'), detail: L('waitAMinuteAndTry', 'Wait a minute and try again.') });
    }

    protected clientAddress(req: Request): string {
        return this.clients.clientKey(req as unknown as http.IncomingMessage);
    }

    /** The bucket of a client address: the address itself, or its /64 for IPv6 (one host usually owns a whole /64). */
    protected rateLimitKey(address: string): string {
        if (net.isIP(address) !== 6) {
            return address;
        }
        const [head, tail = ''] = address.split('::', 2);
        const headParts = head ? head.split(':') : [];
        const tailParts = tail ? tail.split(':') : [];
        const missing = Math.max(0, 8 - headParts.length - tailParts.length);
        const groups = address.includes('::') ? [...headParts, ...Array(missing).fill('0'), ...tailParts] : headParts;
        return `${groups.slice(0, 4).map(group => (group || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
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

/** Localized text of the link page messages (`theia/qaap/handoff/page/<key>`). */
function L(key: string, defaultValue: string): string {
    return nls.localize(`theia/qaap/handoff/page/${key}`, defaultValue);
}
