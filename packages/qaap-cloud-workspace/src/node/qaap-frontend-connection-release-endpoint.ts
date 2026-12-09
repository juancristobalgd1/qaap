// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { json } from 'body-parser';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { FrontendConnectionService } from '@theia/core/lib/node/messaging/frontend-connection-service';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH, QAAP_FRONTEND_ID_PATTERN } from '../common/qaap-cloud-api-types';

/** What {@link QaapFrontendConnectionReleaseEndpoint} needs of the frontend connection service. */
interface QaapMarkableFrontendConnectionService {
    markForClose(frontEndId: string): void;
}

/**
 * `POST /qaap/api/frontend-connection/release {frontendId}`: the page with that frontend id was unloaded, so its
 * connection context (plugin host and language servers included) is freed at once instead of after the reconnect
 * grace (`frontendConnectionTimeout`). Sent by `QaapFrontendConnectionReleaseContribution` as a `pagehide` beacon;
 * `QaapWebsocketFrontendConnectionService.markForClose` closes a context whose socket has already dropped.
 *
 * Signed-in only, same cross-site guard as the other cookie-authenticated mutations. The id is a random UUID the
 * page generated, so the worst a forged call could do is end a connection whose id it somehow knew; per-tenant
 * backends only ever hold their owner's connections.
 */
@injectable()
export class QaapFrontendConnectionReleaseEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(FrontendConnectionService)
    protected readonly connections: FrontendConnectionService;

    configure(app: Application): void {
        app.post(QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH, json({ limit: '1kb' }), (req, res) => this.handleRelease(req, res));
    }

    protected handleRelease(req: Request, res: Response): void {
        // Same guard as the other cookie-authenticated mutations (see qaap-tenant-update-endpoint.ts): browsers
        // always send Sec-Fetch-Site; a request without it must be JSON, which a cross-site form cannot send.
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            res.status(403).json({ error: 'Cross-site request refused.' });
            return;
        }
        if (fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
            res.status(415).json({ error: 'Send the request as application/json.' });
            return;
        }
        if (this.auth.authenticate(req).kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const frontendId = (req.body as { frontendId?: unknown } | undefined)?.frontendId;
        if (typeof frontendId !== 'string' || !QAAP_FRONTEND_ID_PATTERN.test(frontendId)) {
            res.status(400).json({ error: 'Missing or invalid "frontendId".' });
            return;
        }
        const service = this.connections as Partial<QaapMarkableFrontendConnectionService>;
        if (typeof service.markForClose === 'function') {
            service.markForClose(frontendId);
        }
        res.status(204).end();
    }
}
