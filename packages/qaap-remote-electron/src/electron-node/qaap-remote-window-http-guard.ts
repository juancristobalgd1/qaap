// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import express = require('@theia/core/shared/express');
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { BackendApplicationContribution, EarlyExpressMiddleware } from '@theia/core/lib/node/backend-application';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';

/**
 * The HTTP side of the origin rule. The Electron security-token cookie is sent to every `localhost` port, so a page of an SSH
 * window (served by the server) can make the browser send a request with it to the desktop's local backend. The
 * browser always adds the page's `Origin` to such a request unless it is a plain GET, and a GET changes nothing and shows its
 * answer to nobody (no CORS headers are sent). This refuses the requests whose `Origin` is the page of a LIVE SSH
 * connection: the local backend's HTTP routes are not for the window of a server.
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
        if (this.windowOrigin.tunnelPortOf(req) === undefined) {
            next();
            return;
        }
        // The route and the method are logged, never the query or the body.
        this.logger.warn(`Refused an HTTP ${req.method} request from a window of an SSH server to the local backend.`);
        res.status(403).type('text/plain').send('Forbidden');
    }
}
