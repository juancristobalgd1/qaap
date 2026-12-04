// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as cookie from 'cookie';
import * as fs from 'fs';
import * as http from 'http';
import express = require('@theia/core/shared/express');
import { inject, injectable, named, optional } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { BackendApplicationContribution, EarlyExpressMiddleware } from '@theia/core/lib/node/backend-application';
import { BackendRemoteService } from '@theia/core/lib/node/remote/backend-remote-service';
import { WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { ElectronTokenValidator } from '@theia/core/lib/electron-node/token/electron-token-validator';
import { QAAP_REMOTE_TOKEN_QUERY_PARAMETER } from '../common/qaap-remote-connection-token-protocol';
import { QAAP_REMOTE_TOKEN_FILE_ENV, QaapRemoteConnectionCredentials } from './qaap-remote-connection-credentials';

/** The routes the agents of the server call with their own token and no cookie (see `QaapToolGateElectronTokenValidator`). */
interface TokenAuthenticatedRoutes {
    isToolGateRequest?(request: http.IncomingMessage): boolean;
}

/** Minimum time between two log lines about refused requests: a local user hammering the port must not flood the log. */
const REFUSAL_LOG_INTERVAL_MS = 60_000;

/**
 * Authentication of the backend that Qaap starts ON an SSH server.
 *
 * That backend listens on the server's loopback and has no sign-in (it is the single-user desktop mode), so without this any
 * other user of a shared server could connect to its port and drive its terminals and agents as the SSH user. The desktop
 * generates a 256-bit token for the connection and puts it in a file only that user can read; the backend reads the file at
 * start and deletes it. The token never appears in a command line or in the environment.
 *
 * Every HTTP request and WebSocket upgrade must then carry the connection's cookie, except the routes the agents' own
 * processes call with their own per-task token (the tool gate, delegation, preview and MCP routes: the same ones the desktop's
 * local backend leaves open for them). The window gets the cookie on its first request, which carries the token in the query
 * (`?qaapRemoteToken=`): the guard sets an `HttpOnly`, `SameSite=Strict` cookie and redirects to the same URL without it.
 *
 * Cookies of `localhost` are shared by every port, so the cookie alone does not say WHICH page sent a request: the JavaScript of server B, in a
 * window that shows server B through tunnel B, can make the browser send `ws://localhost:<tunnel A>/…` with the cookie of connection A (the cookie
 * is `SameSite=Strict`, but another port of `localhost` is the same SITE). So every request must also be the window's own, as the browser says
 * (it sets both headers and a page cannot change them): a WebSocket or a request that changes things must carry no `Origin` or exactly
 * `http://<its Host>`, and `Sec-Fetch-Site`, when the browser sends it, must be `same-origin` (or `none`: the user or the desktop opening the
 * address). `same-site` is exactly the other-port case and is refused, as is `cross-site`. A request without these headers is not a browser's
 * (the agents' own processes, scripts) and then only the cookie, or the agent's token on its own routes, speaks for it.
 *
 * It is fail-closed: a backend started as remote that cannot read valid credentials answers 401 to everything.
 */
@injectable()
export class QaapRemoteConnectionGuard implements BackendApplicationContribution, WsRequestValidatorContribution {

    @inject(BackendRemoteService)
    protected readonly backendRemoteService: BackendRemoteService;

    @inject(EarlyExpressMiddleware)
    protected readonly earlyMiddleware: EarlyExpressMiddleware;

    @inject(ElectronTokenValidator) @optional()
    protected readonly tokenAuthenticatedRoutes: TokenAuthenticatedRoutes | undefined;

    @inject(ILogger) @named('qaap-remote-electron:QaapRemoteConnectionGuard')
    protected readonly logger: ILogger;

    protected active = false;
    protected credentials: QaapRemoteConnectionCredentials | undefined;
    protected lastRefusalLog = 0;

    initialize(): void {
        this.active = this.isRemoteBackend();
        if (!this.active) {
            return;
        }
        this.credentials = this.readCredentials();
        if (!this.credentials) {
            this.logger.error('The connection token of this SSH server backend is missing or invalid: every request will be refused.');
        }
        this.earlyMiddleware.handlers.push((req, res, next) => this.handleRequest(req, res, next));
    }

    /** `--remote` is what Theia calls a backend started for an SSH connection; the environment flag is Qaap's own marker of the same thing. */
    protected isRemoteBackend(): boolean {
        return this.backendRemoteService.isRemoteServer() || process.env.QAAP_REMOTE_BACKEND === '1';
    }

    allowWsUpgrade(request: http.IncomingMessage): boolean {
        if (!this.active) {
            return true;
        }
        if (!this.isOwnWindowRequest(request, true)) {
            this.logRefusal('WebSocket upgrade from another origin');
            return false;
        }
        if (this.hasValidCookie(request)) {
            return true;
        }
        this.logRefusal('WebSocket upgrade');
        return false;
    }

    protected handleRequest(req: express.Request, res: express.Response, next: express.NextFunction): void {
        if (!this.isOwnWindowRequest(req, false)) {
            this.logRefusal('HTTP request from another origin');
            res.status(403).type('text/plain').setHeader('Cache-Control', 'no-store');
            res.send('Forbidden');
            return;
        }
        if (this.hasValidCookie(req) || this.isTokenAuthenticatedRoute(req)) {
            next();
            return;
        }
        if (this.credentials && this.isFirstRequestOfWindow(req, this.credentials)) {
            res.cookie(this.credentials.cookieName, this.credentials.token, { httpOnly: true, sameSite: 'strict', path: '/' });
            res.setHeader('Cache-Control', 'no-store');
            res.redirect(302, this.withoutToken(req.originalUrl));
            return;
        }
        this.logRefusal('HTTP request');
        res.status(401).type('text/plain').setHeader('Cache-Control', 'no-store');
        res.send('Unauthorized');
    }

    /**
     * Whether the browser says this request comes from the page this backend served (see the class comment). Headers that are not
     * a single plain value count against the request. Only a WebSocket upgrade and a request that changes things are held to the `Origin`
     * rule: a plain GET carries `Origin` only for a cross-origin fetch, which `Sec-Fetch-Site` already covers.
     */
    protected isOwnWindowRequest(request: http.IncomingMessage, isUpgrade: boolean): boolean {
        const site = request.headers['sec-fetch-site'];
        if (site !== undefined && site !== 'same-origin' && site !== 'none') {
            return false;
        }
        const method = request.method ?? 'GET';
        if (!isUpgrade && (method === 'GET' || method === 'HEAD')) {
            return true;
        }
        const origin = request.headers.origin;
        return origin === undefined || origin === `http://${request.headers.host}`;
    }

    /** A GET or HEAD whose query carries the connection's token: the window asking for its cookie. A request that changes things never does. */
    protected isFirstRequestOfWindow(req: express.Request, credentials: QaapRemoteConnectionCredentials): boolean {
        return (req.method === 'GET' || req.method === 'HEAD')
            && QaapRemoteConnectionCredentials.tokenMatches(credentials.token, req.query?.[QAAP_REMOTE_TOKEN_QUERY_PARAMETER]);
    }

    protected isTokenAuthenticatedRoute(request: http.IncomingMessage): boolean {
        try {
            return this.tokenAuthenticatedRoutes?.isToolGateRequest?.(request) === true;
        } catch {
            return false;
        }
    }

    protected hasValidCookie(request: http.IncomingMessage): boolean {
        if (!this.credentials) {
            return false;
        }
        const header = request.headers.cookie;
        if (typeof header !== 'string') {
            return false;
        }
        try {
            return QaapRemoteConnectionCredentials.tokenMatches(this.credentials.token, cookie.parse(header)[this.credentials.cookieName]);
        } catch {
            return false;
        }
    }

    /** The URL of the request without the token parameter, as a path: never an absolute or protocol-relative URL. */
    protected withoutToken(originalUrl: string): string {
        const url = new URL(originalUrl, 'http://localhost');
        url.searchParams.delete(QAAP_REMOTE_TOKEN_QUERY_PARAMETER);
        return `/${url.pathname.replace(/^\/+/, '')}${url.search}`;
    }

    /** Reads the credentials file named by the environment and deletes it; `undefined` when there is none or it is not valid. */
    protected readCredentials(): QaapRemoteConnectionCredentials | undefined {
        const file = process.env[QAAP_REMOTE_TOKEN_FILE_ENV];
        // Nothing below needs the variable, and the processes this backend starts (terminals, agents) should not inherit it.
        delete process.env[QAAP_REMOTE_TOKEN_FILE_ENV];
        if (!file) {
            return undefined;
        }
        try {
            return QaapRemoteConnectionCredentials.parse(fs.readFileSync(file, 'utf8'));
        } catch {
            return undefined;
        } finally {
            try {
                fs.unlinkSync(file);
            } catch {
                // Already gone: the next start writes a new file anyway.
            }
        }
    }

    protected logRefusal(what: string): void {
        const now = Date.now();
        if (now - this.lastRefusalLog >= REFUSAL_LOG_INTERVAL_MS) {
            this.lastRefusalLog = now;
            this.logger.warn(`Refused a ${what} without the connection token (more may follow; the log is limited to one line per minute).`);
        }
    }
}
