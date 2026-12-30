// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import * as http from 'http';
import type { Duplex } from 'stream';
import { QAAP_PUSH_PREFERENCES_PATH } from '@theia/qaap-shared-core/lib/common/qaap-notification-kinds';
import { nls } from '@theia/core/lib/common/nls';
import { injectable, inject, optional } from '@theia/core/shared/inversify';
import { WsRequestValidator } from '@theia/core/lib/node/ws-request-validators';
import { BrowserConnectionToken, BROWSER_TOKEN_COOKIE_NAME } from '@theia/core/lib/node/hosting/browser-connection-token';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response, NextFunction } from '@theia/core/shared/express';
import { QAAP_AUTH_API_PATH, QAAP_GITHUB_API_PATH, QAAP_HEALTH_API_PATH, QAAP_GITHUB_OAUTH_CALLBACK_PATH, QAAP_GITHUB_OAUTH_START_PATH, type QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    createQaapTenantBackendAssertion,
    QAAP_TENANT_BACKEND_ASSERTION_HEADER,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { filterQaapReservedSetCookies, QAAP_PREVIEW_ACCESS_COOKIE_NAME, stripQaapReservedCookies } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-forward-headers';
import { QAAP_DEV_PREVIEW_PREFIX, QAAP_IDENTITY_PREVIEW_PREFIX } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import { QAAP_CLIENT_ERROR_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-client-error-report';
import { QAAP_REMOTE_SSH_API_PATH } from '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol';
import { QAAP_HANDOFF_API_PATH, QAAP_HANDOFF_PAGE_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QAAP_FEEDBACK_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { QAAP_TENANT_EGRESS_HOSTS_PATH } from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import { QaapBillingStore } from './qaap-billing-store';
import { QaapCloudPlanPage } from './qaap-cloud-plan-page';
import { fetchWhopMembership } from './qaap-whop-billing';
import { QAAP_BILLING_API_PATH, QAAP_PUSH_NOTIFY_PATH, QAAP_PUSH_SUBSCRIBE_PATH, QAAP_PUSH_VAPID_PATH, QAAP_TENANT_RUNTIME_API_PATH, QAAP_TENANT_UPDATE_API_PATH, type QaapTenantActivityReason } from '../common/qaap-cloud-api-types';
import { parseQaapPreviewHostLabel, resolveQaapPreviewBaseDomain } from '@theia/qaap-shared-core/lib/node/qaap-preview-host';
import { QAAP_PREVIEW_ROUTE_HEADER, parseQaapPreviewRoutes, type QaapPreviewRoute } from '@theia/qaap-shared-core/lib/common/qaap-preview-route';
import { parseQaapPublicPreviewSharePath } from '../common/qaap-preview-share';
import { QAAP_EXTERNAL_TASK_SIGNATURE_HEADER } from '../common/qaap-external-task';
import { QaapTenantPreviewRouteTable } from './qaap-tenant-preview-route-table';
import { QaapDockerOrchestrator, type QaapTenantBackendTarget } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapFrontendStaticManifest } from './qaap-frontend-static-manifest';
import { QaapControlPlaneRpcGuard } from './qaap-control-plane-rpc-guard';
import {
    applyQaapPreviewShareBaseHeaders,
    answerQaapPreviewSharePreflight,
    buildQaapPreviewShareRequestHeaders,
    buildQaapPreviewShareUpgradeResponseHeaders,
    isQaapServiceWorkerScriptRequest,
    isQaapShareDocumentRequest,
    refuseQaapServiceWorkerRequest,
    writeQaapPreviewShareResponse,
} from './qaap-preview-share-headers';

const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);

/** Floor for the response wait when the tenant cold start consumed (almost) the whole budget. */
const TENANT_PROXY_MIN_RESPONSE_WAIT_MS = 5_000;

/**
 * HTTP server keep-alive timeout (ms): strictly above Caddy's `transport http { keepalive 30s }`
 * so the reverse proxy always closes idle connections first instead of writing a POST onto a
 * socket Node just closed (which produces TCP RST -> HTTP 502 "read: connection reset by peer").
 */
export const QAAP_HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** Must exceed {@link QAAP_HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS} per Node's http.Server contract. */
export const QAAP_HTTP_SERVER_HEADERS_TIMEOUT_MS = 70_000;

/** How long a per-tenant "control plane may serve the static frontend" decision is reused by assets. */
const STATIC_SERVING_DECISION_TTL_MS = 30_000;

/** Diagnostic response header: which process served a static frontend request. */
const QAAP_STATIC_ORIGIN_HEADER = 'X-Qaap-Static-Origin';

/**
 * Authenticated static frontend requests the early router handed back to the control plane's own
 * listeners. They must not be proxied again by the Express middleware in `configure()`, which runs
 * after `serveGzipped` may already have rewritten `req.url` to `*.gz`, so they are tracked by object.
 */
const CONTROL_PLANE_STATIC_REQUESTS = new WeakSet<http.IncomingMessage>();

/** Responses that turned out to be an event stream: from then on, an open connection and not a request being served. */
const EVENT_STREAM_RESPONSES = new WeakSet<http.ServerResponse>();

type QaapAuthenticatedContext = Extract<QaapGithubAuthContext, { kind: 'authenticated' }>;
type QaapStaticOrigin = 'control-plane' | 'tenant';

/**
 * Routes an authenticated browser session to the complete Theia backend running in its tenant
 * container. The outer Theia process remains a small control-plane for OAuth, health and login;
 * all IDE HTTP, RPC and WebSocket traffic is served by the tenant backend.
 */
@injectable()
export class QaapTenantBackendProxyContribution implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    @inject(WsRequestValidator)
    protected readonly wsRequestValidator: WsRequestValidator;

    @inject(QaapTenantActivityTracker)
    protected readonly activity: QaapTenantActivityTracker;

    @inject(QaapTenantPreviewRouteTable)
    protected readonly previewRoutes: QaapTenantPreviewRouteTable;

    @inject(QaapFrontendStaticManifest)
    protected readonly staticManifest: QaapFrontendStaticManifest;

    @inject(QaapBillingStore) @optional()
    protected readonly billing: QaapBillingStore | undefined;

    protected readonly planPage = new QaapCloudPlanPage();

    @inject(QaapBackgroundWorkGate) @optional()
    protected readonly workGate: QaapBackgroundWorkGate | undefined;

    @inject(BrowserConnectionToken) @optional()
    protected readonly browserConnectionToken: BrowserConnectionToken | undefined;

    /** Per-tenant "same build as the control plane" decisions (see {@link staticServingAllowed}). */
    protected readonly staticServingDecisions = new Map<string, { readonly allowed: boolean; readonly at: number }>();
    protected readonly staticServingDecisionsInFlight = new Map<string, Promise<boolean>>();

    configure(app: Application): void {
        app.use((req: Request, res: Response, next: NextFunction) => {
            if (!this.docker.isBackendPerTenantEnabled() || this.isControlPlanePath(req.url) || CONTROL_PLANE_STATIC_REQUESTS.has(req)) {
                next();
                return;
            }
            void this.proxyAuthenticatedRequest(req, res, next);
        });
    }

    onStart(server: http.Server): void {
        this.configureServerKeepAlive(server);
        // Theia and preview contributions register upgrade listeners during startup. Install after
        // those listeners are present, then dispatch non-tenant upgrades back to the original set.
        setImmediate(() => {
            this.installUpgradeRouter(server);
            this.installRequestRouter(server);
        });
    }

    /**
     * Raises Node's default 5s `keepAliveTimeout` above Caddy's 30s upstream keepalive (and keeps
     * `headersTimeout` strictly greater than `keepAliveTimeout`) on both the control plane and
     * every tenant backend, preventing stale-socket TCP RST -> 502 races on POST requests.
     */
    protected configureServerKeepAlive(server: http.Server): void {
        if (typeof server.keepAliveTimeout === 'number' && server.keepAliveTimeout < QAAP_HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS) {
            server.keepAliveTimeout = QAAP_HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS;
        }
        if (typeof server.headersTimeout === 'number' && server.headersTimeout <= server.keepAliveTimeout) {
            server.headersTimeout = Math.max(QAAP_HTTP_SERVER_HEADERS_TIMEOUT_MS, server.keepAliveTimeout + 5_000);
        }
    }

    /**
     * Routes authenticated tenant HTTP traffic BEFORE Express and Socket.IO see it.
     *
     * The Express middleware above only runs after every contribution loaded earlier (plugin-ext,
     * filesystem, mini-browser, the dev-preview endpoint, ...) had its chance, and Socket.IO's
     * long-polling transport never reaches Express at all (engine.io intercepts `/socket.io/` on
     * the server's `request` event). Without this router the browser's IDE session, terminals and
     * preview registry silently stayed on the control plane while the agent ran in the tenant
     * backend: a dev server the agent started was invisible to the preview proxy and to the
     * Preview pill. Set `QAAP_TENANT_PROXY_EARLY_ROUTING=0` to fall back to middleware routing.
     */
    protected installRequestRouter(server: http.Server): void {
        if (!this.isEarlyRequestRoutingEnabled()) {
            return;
        }
        const originalListeners = server.listeners('request').slice();
        for (const listener of originalListeners) {
            server.removeListener('request', listener as (...args: any[]) => void);
        }
        const dispatchOriginal = (request: http.IncomingMessage, response: http.ServerResponse): void => {
            for (const listener of originalListeners) {
                listener.call(server, request, response);
            }
        };
        server.on('request', (request: http.IncomingMessage, response: http.ServerResponse) => {
            // Tenant-routed and public-preview requests never reach the original listeners (which include the
            // lifecycle's own marking), so mark here. Proxied responses drop the upstream's hop-by-hop headers and
            // writeHead merges with this one. Upgrades go through 'upgrade' and are not affected.
            this.workGate?.markConnectionCloseIfWindingDown(response);
            if (!this.docker.isBackendPerTenantEnabled()) {
                dispatchOriginal(request, response);
                return;
            }
            const publicRoute = this.publicPreviewRouteFor(request);
            if (publicRoute) {
                void this.routePublicPreviewRequest(request, response, publicRoute, dispatchOriginal);
                return;
            }
            if (this.isControlPlanePath(request.url)) {
                dispatchOriginal(request, response);
                return;
            }
            const context = this.auth.authenticate(request as Request);
            if (context.kind !== 'authenticated') {
                dispatchOriginal(request, response);
                return;
            }
            void this.routeAuthenticatedRequest(request, response, context, dispatchOriginal);
        });
    }

    /**
     * Static frontend files (index.html, bundle.js, ~1,600 chunks, media) are build artifacts shared
     * by the control plane and every tenant backend of the same build. Serving them here while the
     * tenant backend warms in the background turns a cold first load from "wait for the container,
     * then download" into "download while the container starts"; only RPC/WebSocket traffic waits.
     */
    protected async routeAuthenticatedRequest(
        request: http.IncomingMessage,
        response: http.ServerResponse,
        context: QaapAuthenticatedContext,
        dispatchOriginal: (request: http.IncomingMessage, response: http.ServerResponse) => void,
    ): Promise<void> {
        if (await this.refuseWithoutPlan(request, response, context.userLogin, request.url, () => dispatchOriginal(request, response))) {
            return;
        }
        const origin = await this.staticOriginFor(request, response, context, request.url);
        if (origin === 'control-plane') {
            CONTROL_PLANE_STATIC_REQUESTS.add(request);
            dispatchOriginal(request, response);
            return;
        }
        await this.routeRequestToTenant(request, response, context.userLogin, context.session);
    }

    /**
     * Everything behind this proxy runs on our servers and needs a cloud plan. Without one no backend is started: a page
     * navigation gets the plans, any other request a 402. The public pages stay reachable, for the free desktop app.
     */
    protected async refuseWithoutPlan(
        request: http.IncomingMessage,
        response: http.ServerResponse,
        userLogin: string,
        rawUrl: string | undefined,
        servePublic: () => void,
    ): Promise<boolean> {
        if (!this.billing || await this.billing.hasCloudAccess(userLogin)) {
            return false;
        }
        const pathname = (rawUrl ?? '/').split('?', 1)[0];
        if (request.method === 'GET' && (pathname.startsWith('/landing/') || pathname === '/qaap/desktop-downloads.json')) {
            CONTROL_PLANE_STATIC_REQUESTS.add(request);
            servePublic();
            return true;
        }
        if (request.method !== 'GET' || !(request.headers.accept ?? '').includes('text/html')) {
            this.writeJson(response, 402, { error: 'plan_required', message: nls.localize('theia/qaap/cloudPlan/required', 'Qaaq in the cloud needs a plan.') });
            return true;
        }
        const account = await this.billing.getOrCreateAccount(userLogin);
        const nonce = crypto.randomBytes(16).toString('base64');
        const overdue = account.planId !== 'free' && account.subscriptionId
            // Whop may not answer: the page is still worth showing.
            ? { planId: account.planId, manageUrl: (await fetchWhopMembership(account.subscriptionId).catch(() => undefined))?.manageUrl } : undefined;
        const html = this.planPage.render({ login: userLogin, ended: account.provider === 'whop', overdue }, nonce);
        response.writeHead(402, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': Buffer.byteLength(html),
            'Cache-Control': 'no-store',
            'Content-Security-Policy': this.planPage.contentSecurityPolicy(nonce),
            'Referrer-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
        });
        response.end(html);
        return true;
    }

    /**
     * `undefined` for anything that is not a static frontend file. For static files the tenant
     * backend is warmed (never awaited) and the serving origin is decided and advertised.
     */
    protected async staticOriginFor(
        request: http.IncomingMessage,
        response: http.ServerResponse,
        context: QaapAuthenticatedContext,
        rawUrl: string | undefined,
    ): Promise<QaapStaticOrigin | undefined> {
        if (!this.staticManifest || !this.isStaticFromControlPlaneEnabled()) {
            return undefined;
        }
        const classification = this.staticManifest.classify(request.method, rawUrl);
        if (!classification.static) {
            return undefined;
        }
        let origin: QaapStaticOrigin = 'tenant';
        // Without a tenant root the tenant path answers 403 exactly as before.
        const root = this.auth.userWorkspaceRoot(context);
        if (root) {
            this.activity.touch(context.userLogin, 'user');
            this.docker.warmTenantBackend(context.userLogin, root);
            const allowed = await this.staticServingAllowed(context.userLogin, classification.isNavigation).catch(() => false);
            origin = allowed ? 'control-plane' : 'tenant';
        }
        if (!response.headersSent) {
            response.setHeader(QAAP_STATIC_ORIGIN_HEADER, origin);
        }
        return origin;
    }

    /**
     * The control plane may serve a tenant's static frontend only when the tenant backend runs (or
     * will run once ensured) exactly the control plane's build: a different bundle would speak RPC
     * to a backend it was not built for. Navigations re-check; assets reuse the decision for a short
     * while (one first load fetches ~1,600 chunks) and concurrent checks share one prediction.
     */
    protected async staticServingAllowed(userLogin: string, isNavigation: boolean): Promise<boolean> {
        const key = userLogin.trim().toLowerCase();
        const cached = this.staticServingDecisions.get(key);
        if (!isNavigation && cached && Date.now() - cached.at < STATIC_SERVING_DECISION_TTL_MS) {
            return cached.allowed;
        }
        const inFlight = this.staticServingDecisionsInFlight.get(key);
        if (inFlight) {
            return inFlight;
        }
        const decision = this.computeStaticServingAllowed(userLogin);
        this.staticServingDecisionsInFlight.set(key, decision);
        try {
            const allowed = await decision;
            this.staticServingDecisions.set(key, { allowed, at: Date.now() });
            return allowed;
        } finally {
            this.staticServingDecisionsInFlight.delete(key);
        }
    }

    protected async computeStaticServingAllowed(userLogin: string): Promise<boolean> {
        const ownBuild = process.env.QAAP_BUILD_SHA?.trim();
        if (!ownBuild || ownBuild === 'dev') {
            return false;
        }
        const tenantBuild = await this.docker.predictTenantBackendBuild(userLogin).catch(() => undefined);
        return tenantBuild === ownBuild;
    }

    /** Kill switch: `QAAP_TENANT_STATIC_FROM_CONTROL_PLANE=0` proxies the static frontend to the tenant again. */
    protected isStaticFromControlPlaneEnabled(): boolean {
        return !/^(0|false|off|no)$/i.test(process.env.QAAP_TENANT_STATIC_FROM_CONTROL_PLANE?.trim() ?? '');
    }

    /** The browser gave up (e.g. an abandoned Socket.IO poll) while the tenant backend was being ensured. */
    protected isRequestAbandoned(request: http.IncomingMessage, response: http.ServerResponse): boolean {
        return response.destroyed || request.destroyed || request.socket?.destroyed === true;
    }

    protected async routeRequestToTenant(
        request: http.IncomingMessage,
        response: http.ServerResponse,
        userLogin: string,
        session: { accessToken: string; user: QaapAuthSessionUser },
    ): Promise<void> {
        this.activity.touch(userLogin, 'user');
        // Requests that bypass Express also bypass QaapTenantActivityContribution: keep the tenant
        // busy for the lifetime of each proxied request so the reaper never stops a backend that
        // is streaming an agent run, a long poll or a preview.
        const release = this.activity.beginOperation(userLogin,
            `http:${request.method}:${(request.url ?? '/').split('?', 1)[0]}:${Date.now()}`, this.activityReasonFor(request.url),
            () => this.isSocketIoPath(request.url) || EVENT_STREAM_RESPONSES.has(response));
        response.once('finish', release);
        response.once('close', release);
        const deadline = Date.now() + this.getTenantProxyIdleTimeoutMs();
        try {
            const socketIo = this.isSocketIoPath(request.url);
            if (socketIo) {
                QaapControlPlaneRpcGuard.markRoutedToTenantBackend(request);
            }
            if (socketIo && this.wsRequestValidator && !await this.wsRequestValidator.allowWsUpgrade(request)) {
                // Same outer check Socket.IO's allowRequest applies to the polling handshake.
                this.writeJson(response, 403, { error: 'Forbidden' });
                return;
            }
            const root = this.auth.userWorkspaceRoot({ kind: 'authenticated', userLogin, session, sessionId: '' });
            if (!root) {
                this.auth.logSecurityEvent('ownership_denied', { action: 'workspace_path', userLogin, reason: 'tenant_root_missing' });
                this.writeJson(response, 403, { error: 'Forbidden' });
                return;
            }
            const target = await this.docker.ensureTenantBackend(userLogin, root);
            if (this.isRequestAbandoned(request, response)) {
                // Never open an orphan upstream request (and Socket.IO handshake) nobody will read.
                return;
            }
            const assertion = this.createTenantAssertion(userLogin, session);
            let socketIoHeaders: Record<string, string> | undefined;
            if (socketIo) {
                const tenantConnectionToken = this.docker.getTenantBackendConnectionToken(userLogin);
                if (!tenantConnectionToken) {
                    this.writeJson(response, 503, { error: 'Tenant backend is not ready' });
                    return;
                }
                // The tenant's Socket.IO validates its own connection token and Origin for the
                // polling transport exactly like for the WebSocket upgrade.
                socketIoHeaders = {
                    cookie: `theia-connection-token=${encodeURIComponent(tenantConnectionToken)}`,
                    origin: `http://${target.host}:${target.port}`,
                };
            }
            const retryOnConnectFailure = socketIo ? undefined : async (): Promise<void> => {
                const retryTarget = await this.docker.ensureTenantBackend(userLogin, root);
                this.forwardHttp(request as Request, response as Response, retryTarget,
                    this.createTenantAssertion(userLogin, session), userLogin,
                    this.remainingTenantProxyBudgetMs(deadline), undefined, undefined);
            };
            this.forwardHttp(request as Request, response as Response, target, assertion, userLogin,
                this.remainingTenantProxyBudgetMs(deadline), socketIoHeaders, undefined, retryOnConnectFailure);
        } catch (error) {
            this.writeProxyError(response as Response, error, request, userLogin);
        }
    }

    /**
     * Public preview traffic that carries its own capability instead of the IDE session: isolated
     * preview hosts (`<hostLabel>.<QAAP_PREVIEW_BASE_DOMAIN>`, the unguessable label is the capability) and public
     * share links (`/qaap-dev/public/<token>/`). It is routed by identifier, never by the visitor's
     * session, so a signed-in visitor of someone else's share reaches the owner's backend, and never
     * carries the visitor's identity. Set `QAAP_TENANT_PREVIEW_ROUTING=0` to serve it locally.
     */
    protected publicPreviewRouteFor(request: http.IncomingMessage): QaapPreviewRoute | undefined {
        if (/^(0|false|off|no)$/i.test(process.env.QAAP_TENANT_PREVIEW_ROUTING?.trim() ?? '')) {
            return undefined;
        }
        const rawHost = this.firstHeader(request.headers['x-forwarded-host']) ?? this.firstHeader(request.headers.host);
        const hostLabel = parseQaapPreviewHostLabel(rawHost, resolveQaapPreviewBaseDomain());
        if (hostLabel) {
            return { kind: 'preview', id: hostLabel };
        }
        const share = parseQaapPublicPreviewSharePath((request.url ?? '/').split('?', 1)[0]);
        return share ? { kind: 'share', id: share.token } : undefined;
    }

    protected async routePublicPreviewRequest(
        request: http.IncomingMessage,
        response: http.ServerResponse,
        route: QaapPreviewRoute,
        dispatchOriginal: (request: http.IncomingMessage, response: http.ServerResponse) => void,
    ): Promise<void> {
        const tenantLogin = this.previewRoutes.resolve(route.kind, route.id);
        if (!tenantLogin) {
            // Unknown here: legacy shares/previews still served by this process (or its 404).
            dispatchOriginal(request, response);
            return;
        }
        if (route.kind === 'share') {
            applyQaapPreviewShareBaseHeaders(response);
            if (isQaapServiceWorkerScriptRequest(request.headers)) {
                refuseQaapServiceWorkerRequest(response);
                return;
            }
            if (request.method === 'OPTIONS' && request.headers['access-control-request-method'] !== undefined) {
                answerQaapPreviewSharePreflight(request, response);
                return;
            }
        }
        if (this.billing && !await this.billing.hasCloudAccess(tenantLogin)) {
            // Visitors are not told about the owner's plan.
            this.writeJson(response, 404, { error: 'Not found' });
            return;
        }
        this.activity.touch(tenantLogin, 'preview');
        const deadline = Date.now() + this.getTenantProxyIdleTimeoutMs();
        try {
            const target = await this.docker.ensureTenantBackend(tenantLogin, this.docker.tenantRootForLogin(tenantLogin));
            this.forwardHttp(request as Request, response as Response, target, undefined, tenantLogin,
                this.remainingTenantProxyBudgetMs(deadline), undefined, route);
        } catch (error) {
            this.writeProxyError(response as Response, error, request, tenantLogin);
        }
    }

    /**
     * Headers for anonymous public preview traffic: no tenant assertion and no internal `x-qaap-*`
     * header crosses, the public Host survives as `X-Forwarded-Host` (the backend derives the preview
     * id from it) and only the cookies that belong to the preview are kept.
     */
    protected publicPreviewHeaders(
        incoming: http.IncomingHttpHeaders,
        target: QaapTenantBackendTarget,
        route: QaapPreviewRoute,
    ): Record<string, string | string[]> {
        if (route.kind === 'share') {
            return buildQaapPreviewShareRequestHeaders(incoming, `${target.host}:${target.port}`);
        }
        const headers: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(incoming)) {
            const lowerKey = key.toLowerCase();
            if (value !== undefined && !HOP_BY_HOP_HEADERS.has(lowerKey) && lowerKey !== 'host'
                && lowerKey !== 'cookie' && !lowerKey.startsWith('x-qaap-')) {
                headers[lowerKey] = value;
            }
        }
        const publicHost = this.firstHeader(incoming['x-forwarded-host']) ?? this.firstHeader(incoming.host);
        if (publicHost) {
            headers['x-forwarded-host'] = publicHost;
        }
        headers.host = `${target.host}:${target.port}`;
        const cookie = this.publicPreviewCookie(incoming.cookie, route);
        if (cookie) {
            headers.cookie = cookie;
        }
        return headers;
    }

    /** A share is served on the main origin to any visitor: no cookie of the visitor, Qaap's or the app's, crosses. Preview hosts keep their capability. */
    protected publicPreviewCookie(raw: string | string[] | undefined, route: QaapPreviewRoute): string | undefined {
        if (route.kind === 'share') {
            return undefined;
        }
        const capability = this.cookiePairs(raw).filter(pair => pair.startsWith(`${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=`));
        // Isolated preview host: the app's own `theia-connection-token` is not Qaap's and must reach it.
        const app = this.cookiePairs(stripQaapReservedCookies(raw, { isolatedHost: true }));
        const kept = [...capability, ...app];
        return kept.length > 0 ? kept.join('; ') : undefined;
    }

    /** `Set-Cookie` a public preview response may carry (the preview host's capability cookie included). */
    protected publicPreviewSetCookies(
        raw: string | string[] | undefined,
        route: QaapPreviewRoute,
        requestHeaders?: http.IncomingHttpHeaders,
    ): string[] | undefined {
        const entries = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
        const isHttps = this.firstHeader(requestHeaders?.['x-forwarded-proto'])?.toLowerCase() === 'https';
        const secureIsolatedPreview = route.kind === 'preview' && isHttps;
        const kept = route.kind === 'preview'
            ? entries.filter(entry => entry.startsWith(`${QAAP_PREVIEW_ACCESS_COOKIE_NAME}=`)
                || (filterQaapReservedSetCookies(entry, { isolatedHost: true }) ?? []).length > 0)
                .map(entry => secureIsolatedPreview ? this.partitionPreviewConnectionCookie(entry) : entry)
            : filterQaapReservedSetCookies(entries) ?? [];
        return kept.length > 0 ? kept : undefined;
    }

    /** Keep the tenant app's token host-only while allowing it in an HTTPS cross-site preview iframe. */
    protected partitionPreviewConnectionCookie(setCookie: string): string {
        const [cookiePair, ...rawAttributes] = setCookie.split(';');
        if (!cookiePair?.trim().startsWith('theia-connection-token=')) {
            return setCookie;
        }
        const attributes = rawAttributes.map(attribute => attribute.trim()).filter(attribute => attribute.length > 0);
        const kept = attributes.filter(attribute => !/^domain\s*=/i.test(attribute)
            && !/^samesite\s*=/i.test(attribute)
            && !/^secure$/i.test(attribute)
            && !/^partitioned$/i.test(attribute)
            && !/^httponly$/i.test(attribute));
        kept.push('HttpOnly', 'Secure', 'SameSite=None', 'Partitioned');
        return [cookiePair.trim(), ...kept].join('; ');
    }

    protected cookiePairs(raw: string | string[] | undefined): string[] {
        if (raw === undefined) {
            return [];
        }
        return (Array.isArray(raw) ? raw.join('; ') : raw).split(';').map(pair => pair.trim()).filter(pair => pair.length > 0);
    }

    protected firstHeader(value: string | string[] | undefined): string | undefined {
        const first = Array.isArray(value) ? value[0] : value;
        const trimmed = first?.split(',')[0]?.trim();
        return trimmed ? trimmed : undefined;
    }

    /** Remembers the public identifiers `tenantLogin`'s own backend advertised to `tenantLogin`. */
    protected recordAdvertisedPreviewRoutes(headerValue: string | string[] | number | undefined, tenantLogin: string): void {
        for (const route of parseQaapPreviewRoutes(headerValue)) {
            this.previewRoutes.record(route, tenantLogin);
        }
    }

    protected activityReasonFor(url: string | undefined): QaapTenantActivityReason {
        const pathname = (url ?? '/').split('?', 1)[0];
        if (this.isSocketIoPath(pathname)) {
            return 'websocket';
        }
        if (this.isPreviewPath(pathname)) {
            return 'preview';
        }
        if (pathname.startsWith('/qaap/api/agent-')) {
            return 'agent';
        }
        return pathname.startsWith('/qaap/api/jobs') ? 'job' : 'user';
    }

    /** Same-origin dev previews (`/qaap-dev/<port>/`, `/qaap-preview/<id>/`) served by the tenant backend. */
    protected isPreviewPath(url: string | undefined): boolean {
        const pathname = (url ?? '/').split('?', 1)[0];
        return pathname.startsWith(`${QAAP_DEV_PREVIEW_PREFIX}/`) || pathname.startsWith(`${QAAP_IDENTITY_PREVIEW_PREFIX}/`);
    }

    protected isSocketIoPath(url: string | undefined): boolean {
        const pathname = (url ?? '/').split('?', 1)[0];
        return pathname === '/socket.io' || pathname.startsWith('/socket.io/');
    }

    /**
     * A 403 from a tenant's Socket.IO or WebSocket endpoint means the cached connection token is stale:
     * a restarted backend mints a new token that the control plane did not capture. Only 403 qualifies;
     * other statuses are legitimate application answers and must not evict the target.
     */
    protected isStaleTenantConnectionTokenResponse(statusCode: number | undefined): boolean {
        return statusCode === 403;
    }

    protected isEarlyRequestRoutingEnabled(): boolean {
        return !/^(0|false|off|no)$/i.test(process.env.QAAP_TENANT_PROXY_EARLY_ROUTING?.trim() ?? '');
    }

    protected async proxyAuthenticatedRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
        const context = this.auth.authenticate(req);
        if (context.kind !== 'authenticated') {
            next();
            return;
        }
        if (await this.refuseWithoutPlan(req, res, context.userLogin, req.originalUrl || req.url, next)) {
            return;
        }
        // Same static split as the early router; `originalUrl` because `serveGzipped` may already
        // have rewritten `req.url` to the `.gz` sibling.
        if (await this.staticOriginFor(req, res, context, req.originalUrl || req.url) === 'control-plane') {
            next();
            return;
        }
        // The tenant answers `originalUrl` and encodes its own response; `writeHead` would merge in
        // what a compression rewrite (`serveGzipped`, QaapBrotliStaticContribution) already set here,
        // labelling an uncompressed tenant body as gzip / br.
        res.removeHeader('Content-Encoding');
        res.removeHeader('Content-Type');
        this.activity.touch(context.userLogin, 'user');
        // One budget covers the tenant cold start and the wait for response headers, so a request
        // that first had to start the backend still gets its answer (at worst a 504) within
        // max(QAAP_TENANT_ENSURE_TIMEOUT_MS, QAAP_TENANT_PROXY_IDLE_TIMEOUT_MS) + the floor below.
        // The browser budgets (e.g. repository open) are sized above that.
        const deadline = Date.now() + this.getTenantProxyIdleTimeoutMs();
        try {
            const root = this.auth.userWorkspaceRoot(context);
            if (!root) {
                this.auth.denyForbidden(res, req, 'workspace_path', { reason: 'tenant_root_missing' });
                return;
            }
            const target = await this.docker.ensureTenantBackend(context.userLogin, root);
            const assertion = this.createTenantAssertion(context.userLogin, context.session);
            const retryOnConnectFailure = async (): Promise<void> => {
                const retryTarget = await this.docker.ensureTenantBackend(context.userLogin, root);
                this.forwardHttp(req, res, retryTarget,
                    this.createTenantAssertion(context.userLogin, context.session), context.userLogin,
                    this.remainingTenantProxyBudgetMs(deadline));
            };
            this.forwardHttp(req, res, target, assertion, context.userLogin,
                this.remainingTenantProxyBudgetMs(deadline), undefined, undefined, retryOnConnectFailure);
        } catch (error) {
            this.writeProxyError(res, error, req, context.userLogin);
        }
    }

    protected createTenantAssertion(
        tenantLogin: string,
        session: { accessToken: string; user: QaapAuthSessionUser },
    ): string {
        return createQaapTenantBackendAssertion({
            tenantLogin,
            user: session.user,
            githubAccessToken: session.accessToken,
            planId: this.planOf(tenantLogin),
        }, this.docker.getTenantBackendAssertionSecret(tenantLogin));
    }

    /** The user's plan from memory; when it is not there yet it is read for the next request, never waited for. */
    protected planOf(tenantLogin: string): string | undefined {
        const planId = this.billing?.peekEntitlements(tenantLogin)?.planId;
        if (this.billing && !planId) {
            this.billing.getEntitlements(tenantLogin).catch(() => undefined);
        }
        return planId;
    }

    protected installUpgradeRouter(server: http.Server): void {
        const originalListeners = server.listeners('upgrade').slice();
        for (const listener of originalListeners) {
            server.removeListener('upgrade', listener as (...args: any[]) => void);
        }
        server.on('upgrade', (request, socket, head) => {
            if (!this.docker.isBackendPerTenantEnabled()) {
                this.dispatchOriginalUpgrade(originalListeners, request, socket, head, server);
                return;
            }
            const publicRoute = this.publicPreviewRouteFor(request);
            const publicTenant = publicRoute ? this.previewRoutes.resolve(publicRoute.kind, publicRoute.id) : undefined;
            if (publicRoute && publicTenant) {
                // The owner's plan, never the visitor's.
                void this.proxyPublicPreviewWebSocket(request, socket, head, publicRoute, publicTenant);
                return;
            }
            if (publicRoute) {
                // Unknown public identifier: never fall through to the visitor's own backend.
                this.dispatchOriginalUpgrade(originalListeners, request, socket, head, server);
                return;
            }
            const context = this.auth.authenticate(request as Request);
            if (context.kind !== 'authenticated') {
                if (this.isSocketIoPath(request.url)) {
                    // Never hand an anonymous Theia RPC handshake to the control plane's own
                    // Socket.IO server. The other upgrade listeners (agent streams, preview
                    // shares, dev previews) authenticate their callers themselves.
                    this.rejectUpgrade(socket, 401, 'Unauthorized');
                    return;
                }
                this.dispatchOriginalUpgrade(originalListeners, request, socket, head, server);
                return;
            }
            void this.authorizeAndProxyWebSocket(request, socket, head, context.userLogin, context.session, originalListeners, server);
        });
    }

    protected async authorizeAndProxyWebSocket(
        request: http.IncomingMessage,
        socket: Duplex,
        head: Buffer,
        userLogin: string,
        session: { accessToken: string; user: QaapAuthSessionUser },
        originalListeners: readonly Function[],
        server: http.Server,
    ): Promise<void> {
        QaapControlPlaneRpcGuard.markRoutedToTenantBackend(request);
        if (this.wsRequestValidator && !await this.wsRequestValidator.allowWsUpgrade(request)) {
            this.rejectUpgrade(socket, 403, 'Forbidden');
            return;
        }
        if (this.billing && !await this.billing.hasCloudAccess(userLogin)) {
            this.rejectUpgrade(socket, 402, 'Payment Required');
            return;
        }
        await this.proxyWebSocket(request, socket, head, userLogin, session, originalListeners, server);
    }

    /** HMR / app WebSockets of a public preview, routed to the owner's backend like its HTTP. */
    protected async proxyPublicPreviewWebSocket(
        request: http.IncomingMessage,
        socket: Duplex,
        head: Buffer,
        route: QaapPreviewRoute,
        tenantLogin: string,
    ): Promise<void> {
        socket.on('error', () => socket.destroy());
        if (this.billing && !await this.billing.hasCloudAccess(tenantLogin)) {
            socket.destroy();
            return;
        }
        try {
            const target = await this.docker.ensureTenantBackend(tenantLogin, this.docker.tenantRootForLogin(tenantLogin));
            const headers = this.publicPreviewHeaders(request.headers, target, route);
            headers.connection = 'Upgrade';
            headers.upgrade = this.firstHeader(request.headers.upgrade) ?? 'websocket';
            const upstream = http.request({ host: target.host, port: target.port, method: request.method, path: request.url, headers });
            const connectTimer = setTimeout(() => upstream.destroy(new Error('Tenant backend did not accept the WebSocket in time.')),
                this.getTenantWebSocketConnectTimeoutMs());
            upstream.once('upgrade', (response, upstreamSocket, upstreamHead) => {
                clearTimeout(connectTimer);
                const responseHeaders = route.kind === 'share' ? buildQaapPreviewShareUpgradeResponseHeaders(response.headers) : response.headers;
                const lines = Object.entries(responseHeaders).flatMap(([key, value]) =>
                    (Array.isArray(value) ? value : [value]).filter((entry): entry is string => typeof entry === 'string').map(entry => `${key}: ${entry}\r\n`));
                socket.write(`HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? 'Switching Protocols'}\r\n${lines.join('')}\r\n`);
                if (upstreamHead.length > 0) {
                    socket.write(upstreamHead);
                }
                if (head.length > 0) {
                    upstreamSocket.write(head);
                }
                upstreamSocket.on('error', () => socket.destroy());
                upstreamSocket.pipe(socket);
                socket.pipe(upstreamSocket);
            });
            upstream.once('response', response => {
                clearTimeout(connectTimer);
                response.resume();
                socket.destroy();
            });
            upstream.once('error', () => {
                clearTimeout(connectTimer);
                socket.destroy();
            });
            upstream.end();
        } catch {
            socket.destroy();
        }
    }

    protected rejectUpgrade(socket: Duplex, status: number, reason: string): void {
        socket.on('error', () => socket.destroy());
        socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }

    protected dispatchOriginalUpgrade(
        listeners: readonly Function[],
        request: http.IncomingMessage,
        socket: Duplex,
        head: Buffer,
        server: http.Server,
    ): void {
        for (const listener of listeners) {
            listener.call(server, request, socket, head);
        }
    }

    protected async proxyWebSocket(
        request: http.IncomingMessage,
        socket: Duplex,
        head: Buffer,
        userLogin: string,
        session: { accessToken: string; user: QaapAuthSessionUser },
        originalListeners: readonly Function[],
        server: http.Server,
    ): Promise<void> {
        const release = this.activity.beginOperation(userLogin, `websocket:${request.url ?? '/'}:${Date.now()}`, 'websocket');
        socket.once('close', release);
        socket.once('error', release);
        try {
            const root = this.auth.userWorkspaceRoot({ kind: 'authenticated', userLogin, session, sessionId: '' });
            if (!root) {
                socket.destroy();
                return;
            }
            // A WebSocket can be the first request after the reaper stopped or destroyed the
            // backend. Ensure from the authenticated tenant root so cold start is complete for
            // both HTTP and upgrade paths.
            const target = await this.docker.ensureTenantBackend(userLogin, root);
            if (socket.destroyed) {
                // The browser closed the socket during the cold start: no orphan upstream handshake.
                release();
                return;
            }
            const tenantConnectionToken = this.docker.getTenantBackendConnectionToken(userLogin);
            if (!tenantConnectionToken) {
                socket.destroy();
                return;
            }
            const assertion = createQaapTenantBackendAssertion({
                tenantLogin: userLogin,
                user: session.user,
                githubAccessToken: session.accessToken,
                planId: this.planOf(userLogin),
            }, this.docker.getTenantBackendAssertionSecret(userLogin));
            const headers = this.forwardWebSocketHeaders(request.headers, target, assertion, tenantConnectionToken);
            const upstream = http.request({
                host: target.host,
                port: target.port,
                method: 'GET',
                path: request.url,
                headers,
            });
            // Bound only the handshake: a backend that accepts TCP but never answers the upgrade
            // would otherwise hold the browser socket open forever. The upgraded stream is unbounded.
            let connectTimedOut = false;
            let handshakeAnswered = false;
            let clientAborted = false;
            const isConnected = this.trackUpstreamConnected(upstream);
            const connectTimer = setTimeout(() => {
                connectTimedOut = true;
                upstream.destroy(new Error('Tenant backend did not accept the WebSocket in time.'));
            }, this.getTenantWebSocketConnectTimeoutMs());
            upstream.once('upgrade', (response, upstreamSocket, upstreamHead) => {
                handshakeAnswered = true;
                clearTimeout(connectTimer);
                const status = `HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? 'Switching Protocols'}\r\n`;
                const lines = Object.entries(response.headers).flatMap(([key, value]) => {
                    const values = Array.isArray(value) ? value : [value];
                    return values.filter((entry): entry is string => typeof entry === 'string').map(entry => `${key}: ${entry}\r\n`);
                });
                socket.write(`${status}${lines.join('')}\r\n`);
                if (upstreamHead.length > 0) {
                    socket.write(upstreamHead);
                }
                if (head.length > 0) {
                    upstreamSocket.write(head);
                }
                upstreamSocket.pipe(socket);
                socket.pipe(upstreamSocket);
            });
            upstream.once('response', response => {
                handshakeAnswered = true;
                clearTimeout(connectTimer);
                if (this.isStaleTenantConnectionTokenResponse(response.statusCode)) {
                    this.docker.invalidateTenantBackendTarget(userLogin, target);
                }
                release();
                socket.destroy();
            });
            upstream.once('error', error => {
                clearTimeout(connectTimer);
                if (this.shouldEvictTenantBackendTarget(error, connectTimedOut, isConnected(), handshakeAnswered, clientAborted)) {
                    // Same as the HTTP path: drop the cached target so the next upgrade re-ensures it.
                    this.docker.invalidateTenantBackendTarget(userLogin, target);
                }
                release();
                socket.destroy();
            });
            // A browser that leaves before the handshake answer makes the upstream hang up: not a dead backend.
            const markClientAborted = (): void => {
                if (!handshakeAnswered) {
                    clientAborted = true;
                }
            };
            socket.once('error', () => {
                markClientAborted();
                upstream.destroy();
            });
            socket.once('close', markClientAborted);
            upstream.end();
        } catch {
            release();
            socket.destroy();
            // Keep the original listener list referenced so a future refactor cannot accidentally
            // turn a failed tenant lookup into a silent fallback to the shared backend.
            void originalListeners.length;
            void server;
        }
    }

    protected forwardHttp(
        req: Request,
        res: Response,
        target: QaapTenantBackendTarget,
        assertion: string | undefined,
        tenantLogin?: string,
        responseTimeoutMs = this.getTenantProxyIdleTimeoutMs(),
        extraHeaders?: Record<string, string>,
        publicRoute?: QaapPreviewRoute,
        retryOnConnectFailure?: () => Promise<void>,
    ): void {
        const headers = publicRoute
            ? this.publicPreviewHeaders(req.headers, target, publicRoute)
            : { ...this.forwardHeaders(req.headers, target, assertion ?? ''), ...extraHeaders };
        if (publicRoute?.kind === 'share' && isQaapShareDocumentRequest(req.method, req.headers)) {
            // Identity encoding, so the page can be read and the storage shim inserted.
            delete headers['accept-encoding'];
        }
        const previewTraffic = !publicRoute && this.isPreviewPath(req.url);
        if (previewTraffic) {
            // Previewed apps keep their own cookies (sessions, CSRF); Qaap-owned ones never cross.
            const appCookies = stripQaapReservedCookies(req.headers.cookie);
            if (appCookies) {
                headers.cookie = appCookies;
            }
        }
        const body = req.body !== undefined && req.method !== 'GET' && req.method !== 'HEAD'
            ? Buffer.from(JSON.stringify(req.body), 'utf8')
            : undefined;
        if (body) {
            headers['content-length'] = String(body.length);
        }
        const replayableRead = req.method === 'GET' || req.method === 'HEAD';
        // Open a fresh loopback connection per request through the per-tenant TCP ingress relay
        // (`agent: false`) so an idle keep-alive close race on the tenant hop can never produce
        // a spurious ECONNRESET / 502 or evict a healthy tenant target from the cache.
        const upstream = http.request({
            host: target.host,
            port: target.port,
            method: req.method,
            path: req.originalUrl || req.url,
            headers,
            agent: false,
        }, response => {
            // Headers arrived: streaming / long-lived bodies must not be cut by the wait deadline.
            responseStarted = true;
            clearTimeout(responseTimer);
            if (/^text\/event-stream\b/i.test(String(response.headers['content-type'] ?? ''))) {
                EVENT_STREAM_RESPONSES.add(res as http.ServerResponse);
            }
            if (!publicRoute && tenantLogin && this.isSocketIoPath(req.url) && this.isStaleTenantConnectionTokenResponse(response.statusCode)) {
                // The 403 is still forwarded to the browser; engine.io's next poll re-ensures the target
                // and captures the restarted backend's fresh connection token.
                this.docker.invalidateTenantBackendTarget(tenantLogin, target);
            }
            const responseHeaders = { ...response.headers };
            for (const key of Object.keys(responseHeaders)) {
                if (HOP_BY_HOP_HEADERS.has(key.toLowerCase()) || key.toLowerCase() === 'set-cookie') {
                    delete responseHeaders[key];
                }
            }
            delete responseHeaders[QAAP_PREVIEW_ROUTE_HEADER];
            if (publicRoute?.kind === 'share') {
                // A share is another user's page on an opaque origin: no cookie of any kind, the sandbox policy
                // next to the app's own CSP, CORS for this share path only, and the storage shim in documents.
                writeQaapPreviewShareResponse(response, res as http.ServerResponse, req.method, req.headers);
                return;
            }
            if (!publicRoute && assertion && tenantLogin) {
                // Only the tenant's own backend answering the tenant's own authenticated request
                // can register routes, and only to that tenant.
                this.recordAdvertisedPreviewRoutes(response.headers[QAAP_PREVIEW_ROUTE_HEADER], tenantLogin);
            }
            const appSetCookies = publicRoute
                ? this.publicPreviewSetCookies(response.headers['set-cookie'], publicRoute, req.headers)
                : previewTraffic ? filterQaapReservedSetCookies(response.headers['set-cookie']) : undefined;
            if (appSetCookies) {
                responseHeaders['set-cookie'] = appSetCookies;
            } else if (!publicRoute && !previewTraffic) {
                // Early tenant routing bypasses Express (where BrowserConnectionTokenBackendContribution runs),
                // and tenant Set-Cookie headers are stripped above. Issue or refresh the control plane's own
                // connection token cookie here so stale post-deploy tabs or tenants on an older build still
                // receive a valid cookie for subsequent WebSocket upgrades.
                const controlPlaneTokenCookie = this.buildControlPlaneConnectionTokenSetCookie(req);
                if (controlPlaneTokenCookie) {
                    responseHeaders['set-cookie'] = [controlPlaneTokenCookie];
                }
            }
            res.writeHead(response.statusCode ?? 502, responseHeaders);
            response.pipe(res);
        });
        // Hard deadline (not a socket idle timeout, which trickled bytes would keep resetting) for the
        // response headers; a wedged backend otherwise leaves the browser request (e.g. repository
        // open) pending forever. Destroying the upstream request closes its connection, so the
        // tenant backend sees the response 'close' and cancels the work (e.g. kills git).
        let timedOut = false;
        let responseStarted = false;
        let clientAborted = false;
        const isConnected = this.trackUpstreamConnected(upstream);
        const responseTimer = setTimeout(() => {
            timedOut = true;
            upstream.destroy(new Error('Tenant backend did not respond in time.'));
        }, responseTimeoutMs);
        // The browser went away (navigation, client timeout): stop the tenant work as well.
        res.once('close', () => {
            clearTimeout(responseTimer);
            if (!res.writableFinished) {
                clientAborted = true;
                upstream.destroy();
            }
        });
        upstream.once('error', error => {
            clearTimeout(responseTimer);
            if (clientAborted) {
                // Browser/Caddy already closed the request (navigation, AbortController, tab close);
                // we destroyed upstream ourselves — do not log a spurious proxy error or write 502.
                return;
            }
            const connected = isConnected();
            const hangUp = this.isTenantBackendHangUp(error, responseStarted, clientAborted);
            if (this.shouldEvictTenantBackendTarget(error, timedOut, connected, responseStarted, clientAborted)) {
                // Drop the cached target so the next request re-ensures (restarts) the backend.
                this.docker.invalidateTenantBackendTarget(tenantLogin, target);
            }
            // Either a connect failure before any TCP connection, or a hang-up before any response
            // (a relay that outlives its stopped backend). One replay only: it is built without a retry.
            if (retryOnConnectFailure && replayableRead && !timedOut
                && (hangUp || (!connected && this.isTenantBackendConnectError(error)))) {
                // The target cache can outlive a crashed/restarted tenant. A safe read can recover
                // in the same request after invalidation rather than surfacing a transient 502 to
                // the signed-in client.
                void retryOnConnectFailure().catch(retryError => this.writeProxyError(res, retryError, req, tenantLogin));
                return;
            }
            if (timedOut && !res.headersSent) {
                this.drainUnreadRequestBody(req);
                this.writeJson(res, 504, { error: 'Tenant backend timed out', detail: error.message.slice(0, 240) });
                return;
            }
            this.writeProxyError(res, error, req, tenantLogin);
        });
        if (body) {
            upstream.end(body);
        } else if (req.method === 'GET' || req.method === 'HEAD') {
            // These requests have no body, so ending explicitly also makes their one safe retry
            // independent of whether Express or the early router already consumed the request.
            upstream.end();
        } else {
            req.pipe(upstream);
        }
    }

    protected forwardHeaders(
        incoming: http.IncomingHttpHeaders,
        target: QaapTenantBackendTarget,
        assertion: string,
    ): Record<string, string | string[]> {
        const headers: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(incoming)) {
            const lowerKey = key.toLowerCase();
            if (value !== undefined
                && !HOP_BY_HOP_HEADERS.has(lowerKey)
                && lowerKey !== 'host'
                // The browser's control-plane cookie is not needed after the HMAC assertion is
                // minted and must not cross the tenant boundary or appear in tenant logs.
                && lowerKey !== 'cookie'
                // Same for a personal API token (`Authorization: Bearer qaap_pat_…`).
                && !(lowerKey === 'authorization' && /^\s*Bearer\s+qaap_pat_/i.test(String(value)))
                // Only the control plane signs external task hand-offs (QaapExternalTaskIntake); a browser never does.
                && lowerKey !== QAAP_EXTERNAL_TASK_SIGNATURE_HEADER) {
                headers[key] = value;
            }
        }
        headers.host = `${target.host}:${target.port}`;
        headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER] = assertion;
        return headers;
    }

    protected forwardWebSocketHeaders(
        incoming: http.IncomingHttpHeaders,
        target: QaapTenantBackendTarget,
        assertion: string,
        tenantConnectionToken: string,
    ): Record<string, string | string[]> {
        const headers = this.forwardHeaders(incoming, target, assertion);
        // Upgrade and Connection are hop-by-hop headers and are intentionally stripped by
        // forwardHeaders for normal HTTP. They must be restored for this upstream handshake.
        headers.connection = 'Upgrade';
        headers.upgrade = 'websocket';
        // The browser's control-plane token is deliberately not forwarded. The tenant backend
        // receives only its own token, captured from its private health response above.
        headers.cookie = `theia-connection-token=${encodeURIComponent(tenantConnectionToken)}`;
        // The tenant backend validates Origin against its internal Host header. The public origin
        // was already validated by the outer WsRequestValidator before this hop.
        headers.origin = `http://${target.host}:${target.port}`;
        return headers;
    }

    /**
     * Returns a `Set-Cookie` header for the control plane's `theia-connection-token` when the
     * incoming browser request is missing it or carries a stale value (e.g. after a deploy).
     */
    protected buildControlPlaneConnectionTokenSetCookie(req: http.IncomingMessage): string | undefined {
        const expected = this.browserConnectionToken?.value;
        if (!expected) {
            return undefined;
        }
        const existing = this.readCookieValue(req.headers.cookie, BROWSER_TOKEN_COOKIE_NAME);
        if (existing === expected) {
            return undefined;
        }
        return `${BROWSER_TOKEN_COOKIE_NAME}=${encodeURIComponent(expected)}; Path=/; HttpOnly; SameSite=Strict`;
    }

    protected readCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
        if (!cookieHeader) {
            return undefined;
        }
        for (const segment of cookieHeader.split(';')) {
            const eq = segment.indexOf('=');
            if (eq <= 0) {
                continue;
            }
            if (segment.slice(0, eq).trim() === name) {
                const raw = segment.slice(eq + 1).trim();
                try {
                    return decodeURIComponent(raw);
                } catch {
                    return raw;
                }
            }
        }
        return undefined;
    }

    protected isControlPlanePath(url: string | undefined): boolean {
        // Lower-cased: Express matches routes case-insensitively, so `/QAAP/API/HANDOFF/…` must not slip past to a tenant.
        const pathname = (url ?? '/').split('?', 1)[0].toLowerCase();
        return pathname === QAAP_HEALTH_API_PATH
            || pathname.startsWith(`${QAAP_AUTH_API_PATH}/`)
            || pathname === QAAP_GITHUB_OAUTH_START_PATH
            || pathname === QAAP_GITHUB_OAUTH_CALLBACK_PATH
            || pathname === QAAP_TENANT_RUNTIME_API_PATH
            || pathname.startsWith(`${QAAP_TENANT_RUNTIME_API_PATH}/`)
            || pathname === QAAP_TENANT_UPDATE_API_PATH
            // The user's extra egress hosts: only the browser session of the owner may change them, so this
            // is never proxied to (nor accepted from) a tenant backend.
            || pathname === QAAP_TENANT_EGRESS_HOSTS_PATH
            // The user's remote SSH servers and their keys: the browser session of the owner only, never a tenant
            // backend (no private key may ever live in a tenant). Answers 404 while QAAP_REMOTE_SSH is off.
            || pathname === QAAP_REMOTE_SSH_API_PATH
            || pathname.startsWith(`${QAAP_REMOTE_SSH_API_PATH}/`)
            // Desktop ↔ cloud handoff: link codes, link tokens and the approval page live only on the control plane
            // (auth database), never in a tenant. Answers 404 while QAAP_CLOUD_HANDOFF is off.
            || pathname.startsWith(`${QAAP_HANDOFF_API_PATH}/`)
            // Billing: the payment key, the webhook and the accounts live only here. The user's plan reaches the tenant
            // backend signed, in its assertion.
            || pathname === QAAP_BILLING_API_PATH
            || pathname.startsWith(`${QAAP_BILLING_API_PATH}/`)
            // In-app feedback: one inbox in the control plane, never in a tenant.
            || pathname === QAAP_FEEDBACK_API_PATH
            || pathname.startsWith(`${QAAP_FEEDBACK_API_PATH}/`)
            || pathname === QAAP_HANDOFF_PAGE_PATH
            || pathname.startsWith(`${QAAP_HANDOFF_PAGE_PATH}/`)
            // Client failure breadcrumbs always land in the control-plane log, even while a tenant
            // backend is cold-starting, restarting, or returning errors.
            || pathname === QAAP_CLIENT_ERROR_API_PATH
            // Web Push: subscriptions and VAPID keys live only on the control plane (per owner session).
            || pathname === QAAP_PUSH_VAPID_PATH
            || pathname === QAAP_PUSH_SUBSCRIBE_PATH
            || pathname === QAAP_PUSH_NOTIFY_PATH
            || pathname === QAAP_PUSH_PREFERENCES_PATH
            // GitHub delivers webhooks to the control plane, whose inbox hub streams them.
            || pathname === `${QAAP_GITHUB_API_PATH}/webhook`
            || pathname.startsWith(`${QAAP_GITHUB_API_PATH}/inbox/`);
    }

    protected getTenantProxyIdleTimeoutMs(): number {
        const configured = Number.parseInt(process.env.QAAP_TENANT_PROXY_IDLE_TIMEOUT_MS?.trim() ?? '', 10);
        return Number.isInteger(configured) && configured > 0 ? configured : 180_000;
    }

    /** What is left of the per-request budget after ensure, never below a short floor to reach a warm backend. */
    protected remainingTenantProxyBudgetMs(deadline: number): number {
        return Math.max(TENANT_PROXY_MIN_RESPONSE_WAIT_MS, deadline - Date.now());
    }

    protected getTenantWebSocketConnectTimeoutMs(): number {
        const configured = Number.parseInt(process.env.QAAP_TENANT_PROXY_WS_CONNECT_TIMEOUT_MS?.trim() ?? '', 10);
        return Number.isInteger(configured) && configured > 0 ? configured : 15_000;
    }

    /** Report whether the upstream request ever had a connected socket (fresh or reused keep-alive). */
    protected trackUpstreamConnected(upstream: http.ClientRequest): () => boolean {
        let connected = false;
        upstream.once('socket', socket => {
            if (!socket.connecting) {
                connected = true;
                return;
            }
            socket.once('connect', () => {
                connected = true;
            });
        });
        return () => connected;
    }

    /**
     * Evict the cached target only when the backend is unreachable: a connect error, a timeout
     * before any TCP connection, or a hang-up before any response. A slow request on a live backend
     * (e.g. a long clone) keeps it cached.
     */
    protected shouldEvictTenantBackendTarget(
        error: unknown,
        timedOut: boolean,
        connected: boolean,
        responseStarted: boolean,
        clientAborted: boolean,
    ): boolean {
        return this.isTenantBackendConnectError(error)
            || (timedOut && !connected)
            || this.isTenantBackendHangUp(error, responseStarted, clientAborted);
    }

    /**
     * The backend accepted the connection and then dropped it before answering (`socket hang up`,
     * ECONNRESET/EPIPE): typically a relay still listening after its container exited. Not a hang-up
     * when the response already started, or when the browser aborted and this proxy closed the upstream.
     */
    protected isTenantBackendHangUp(error: unknown, responseStarted: boolean, clientAborted: boolean): boolean {
        if (responseStarted || clientAborted) {
            return false;
        }
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const message = error instanceof Error ? error.message : undefined;
        return code === 'ECONNRESET' || code === 'EPIPE' || message === 'socket hang up';
    }

    protected isTenantBackendConnectError(error: unknown): boolean {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'ETIMEDOUT';
    }

    protected writeProxyError(res: Response, error: unknown, req?: http.IncomingMessage, tenantLogin?: string): void {
        const message = error instanceof Error ? error.message : String(error);
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const pathname = (req?.url ?? '/').split('?', 1)[0];
        console.warn(`[qaap-tenant-proxy] ${req?.method ?? 'HTTP'} ${pathname} tenant=${tenantLogin ?? '-'} failed: ${code ? `${code} ` : ''}${message.slice(0, 200)}`);
        this.drainUnreadRequestBody(req);
        if (res.headersSent) {
            // Ending normally would pass a cut body off as complete, and the browser may store it.
            if (!res.writableEnded) {
                res.destroy();
            }
            return;
        }
        this.writeJson(res, 502, { error: 'Tenant backend unavailable', detail: message.slice(0, 240) });
    }

    /**
     * Drain any buffered request body bytes before ending an error response so Node does not reset
     * the incoming TCP socket (which turns a structured 502/504 JSON body into a Caddy RST).
     */
    protected drainUnreadRequestBody(req: http.IncomingMessage | undefined): void {
        if (req && !req.complete && !req.destroyed && typeof req.resume === 'function') {
            req.resume();
        }
    }

    /** Works for Express and raw `http.ServerResponse`s (the early request router has no Express). */
    protected writeJson(res: http.ServerResponse, status: number, body: unknown): void {
        if (res.headersSent) {
            res.end();
            return;
        }
        const payload = JSON.stringify(body);
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', Buffer.byteLength(payload));
        res.end(payload);
    }
}
