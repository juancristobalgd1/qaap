// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import express = require('@theia/core/shared/express');
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { BackendApplicationContribution, EarlyExpressMiddleware } from '@theia/core/lib/node/backend-application';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';

/** The names a loopback address is written as in a `Host` header. */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The HTTP side of the origin rule. The Electron security-token cookie is sent to every `localhost` port, so a page of an SSH
 * window (served by the server) can make the browser send a request with it to the desktop's local backend. This refuses every request to
 * the local backend's own origin that is not the desktop's window (see {@link QaapRemoteWindowOrigin}): a page whose `Origin` is another port
 * (a live tunnel or a port the user forwarded), `null` (a sandboxed iframe), or any other site, and a request without `Origin` that the
 * browser marks `same-site` or `cross-site`.
 *
 * The rule closes by default: it used to refuse only the `Origin` of a LIVE tunnel, so `Origin: null`, a forwarded port or a GET without `Origin`
 * went through. The desktop's own window (its `Origin` is the backend's own, or `file://`) and the agents' own processes (the tool gate,
 * delegation and MCP routes: not browsers, so no `Origin` and no `Sec-Fetch-Site`) are not affected.
 *
 * Requests whose `Host` is not the backend's loopback address (an isolated preview host, a plugin webview host) are not the app's own routes: the dev
 * server behind them answers, and they never carry the Electron token cookie, which the browser keeps to the `localhost` host.
 */
@injectable()
export class QaapRemoteWindowHttpGuard implements BackendApplicationContribution {

    @inject(EarlyExpressMiddleware)
    protected readonly earlyMiddleware: EarlyExpressMiddleware;

    @inject(QaapRemoteWindowOrigin)
    protected readonly windowOrigin: QaapRemoteWindowOrigin;

    @inject(ILogger) @named('qaap-remote-electron:QaapRemoteWindowGuard')
    protected readonly logger: ILogger;

    initialize(): void {
        this.earlyMiddleware.handlers.push((req, res, next) => this.guard(req, res, next));
    }

    protected guard(req: express.Request, res: express.Response, next: express.NextFunction): void {
        if (!this.isRequestToLocalOrigin(req) || !this.windowOrigin.isRemoteWindowRequest(req)) {
            next();
            return;
        }
        // The route and the method are logged, never the query or the body.
        this.logger.warn(`Refused an HTTP ${req.method} request from a window that is not the desktop's own (a window of an SSH server, or another site) to the local backend.`);
        res.status(403).type('text/plain').send('Forbidden');
    }

    /** `true` when the request is addressed to this backend by its loopback address and port (what the desktop's window and an SSH window both use). */
    protected isRequestToLocalOrigin(req: express.Request): boolean {
        const host = req.headers.host;
        if (typeof host !== 'string') {
            // HTTP/1.0 or a repeated header: no way to tell, so it is treated as addressed to the backend.
            return true;
        }
        try {
            const parsed = new URL(`http://${host}`);
            return LOOPBACK_HOSTNAMES.has(parsed.hostname) && Number(parsed.port || 80) === req.socket?.localPort;
        } catch {
            return true;
        }
    }
}
