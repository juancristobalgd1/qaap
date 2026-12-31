// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { NextFunction, Request, Response } from '@theia/core/shared/express';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { BrowserConnectionTokenBackendContribution, HttpConnectionValidator } from '@theia/core/lib/node/hosting/browser-connection-token';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';

/**
 * Guards the HTTP routes that opt in to Theia's connection check (file upload and download) with the Qaap session.
 *
 * Theia compares a cookie with this backend's own random token. That is not enough on a public server, which hands the
 * cookie to any visitor, and it cannot work on a tenant backend: the browser holds the control plane's token, not the
 * tenant's. A signed-in caller is checked by session and request origin instead. Skip-auth (desktop, local dev) keeps
 * Theia's check, which stops other web pages from reaching a local backend.
 */
@injectable()
export class QaapHttpConnectionValidator implements HttpConnectionValidator {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    /** Not bound in the Electron backend, where the Electron security token already covers every request. */
    @inject(BrowserConnectionTokenBackendContribution) @optional()
    protected readonly connectionToken: BrowserConnectionTokenBackendContribution | undefined;

    validateRequest(req: Request, res: Response, next: NextFunction): void {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (context.kind === 'skip') {
            if (this.connectionToken) {
                this.connectionToken.validateRequest(req, res, next);
            } else {
                next();
            }
            return;
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        next();
    }
}
