// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { QaapServerActivity } from './qaap-server-activity';
import { WebsocketFrontendConnectionService } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { getQaapBuildIdentity } from '@theia/qaap-shared-core/lib/node/qaap-build-identity';

interface QaapTrackedFrontendConnections {
    getTrackedConnectionCount(): number;
}

/** Local-only evidence for an operator-run isolated drain. Disabled unless explicitly enabled per instance. */
@injectable()
export class QaapBlueGreenDrainStatusEndpoint implements BackendApplicationContribution {

    @inject(QaapServerActivity)
    protected readonly activity: QaapServerActivity;

    @inject(WebsocketFrontendConnectionService)
    protected readonly connections: WebsocketFrontendConnectionService;

    configure(app: Application): void {
        if (process.env.QAAP_BG_ENABLE_DRAIN_STATUS !== '1') {
            return;
        }
        app.get('/qaap/internal/deploy/drain-status', (req, res) => this.handle(req, res));
    }

    protected handle(req: Request, res: Response): void {
        const address = req.socket.remoteAddress?.replace(/^::ffff:/, '');
        if (address !== '127.0.0.1' && address !== '::1') {
            res.status(404).end();
            return;
        }
        const activity = this.activity.snapshot(req.socket);
        const activeTurns = activity.observedActiveTurns;
        const build = getQaapBuildIdentity();
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            ready: true,
            ...(build ? { build } : {}),
            activeConnections: activity.activeConnections,
            activeRequests: activity.activeRequests,
            frontendConnections: (this.connections as WebsocketFrontendConnectionService & QaapTrackedFrontendConnections).getTrackedConnectionCount(),
            activeTurns,
            turnScope: activity.turnScope,
            turnCoverage: activity.turnSourceCoverage,
            retirementAuthorized: false,
        });
    }
}
