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
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { json } from 'body-parser';

interface QaapTrackedFrontendConnections {
    getTrackedConnectionCount(): number;
}

/** Local-only evidence for an operator-run isolated drain. Disabled unless explicitly enabled per instance. */
@injectable()
export class QaapBlueGreenDrainStatusEndpoint implements BackendApplicationContribution {

    @inject(QaapAgentTaskRunner)
    protected readonly taskRunner: QaapAgentTaskRunner;

    @inject(QaapServerActivity)
    protected readonly activity: QaapServerActivity;

    @inject(WebsocketFrontendConnectionService)
    protected readonly connections: WebsocketFrontendConnectionService;

    protected fenceOperation: string | undefined;

    configure(app: Application): void {
        if (process.env.QAAP_BG_ENABLE_DRAIN_STATUS !== '1') {
            return;
        }
        app.get('/qaap/internal/deploy/drain-status', (req, res) => this.handle(req, res));
        // This mutation exists only in runner-created isolated candidates. It is local-only,
        // generation-bound and intentionally does not authorize retirement.
        if (process.env.QAAP_BG_ENABLE_ADMISSION_FENCE === '1') {
            app.use(json());
            app.post('/qaap/internal/deploy/admission-fence', (req, res) => this.handleFence(req, res));
        }
    }

    protected handleFence(req: Request, res: Response): void {
        if (!this.isLoopback(req)) {
            res.status(404).end();
            return;
        }
        const body = req.body as { build?: unknown; generation?: unknown; operationId?: unknown; fenced?: unknown } | undefined;
        const build = getQaapBuildIdentity();
        const generation = process.env.QAAP_BG_GENERATION?.trim();
        if (!build || !generation || body?.build !== build || body.generation !== generation
            || typeof body.operationId !== 'string' || !/^[a-f0-9-]{16,64}$/i.test(body.operationId)
            || typeof body.fenced !== 'boolean') {
            res.status(409).json({ error: 'generation, build, operation, or action mismatch' });
            return;
        }
        if (body.fenced) {
            if (this.fenceOperation && this.fenceOperation !== body.operationId) {
                res.status(409).json({ error: 'another operation owns the admission fence' });
                return;
            }
            this.fenceOperation = body.operationId;
            this.taskRunner.setDrainingForDeploy(true);
        } else {
            if (this.fenceOperation !== body.operationId) {
                res.status(409).json({ error: 'rollback operation does not own the admission fence' });
                return;
            }
            if (this.taskRunner.isDrainingForDeploy()) {
                this.taskRunner.setDrainingForDeploy(false);
            }
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ready: true, build, generation, operationId: this.fenceOperation, fenced: this.taskRunner.isDrainingForDeploy(), scope: 'agent-task-runner-only' });
    }

    protected handle(req: Request, res: Response): void {
        if (!this.isLoopback(req)) {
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
            generation: process.env.QAAP_BG_GENERATION,
            admissionFence: this.taskRunner.isDrainingForDeploy(),
            fenceOperation: this.fenceOperation,
            fenceScope: 'agent-task-runner-only',
            activeConnections: activity.activeConnections,
            activeRequests: activity.activeRequests,
            frontendConnections: (this.connections as WebsocketFrontendConnectionService & QaapTrackedFrontendConnections).getTrackedConnectionCount(),
            activeTurns,
            turnScope: activity.turnScope,
            turnCoverage: activity.turnSourceCoverage,
            retirementAuthorized: false,
        });
    }

    protected isLoopback(req: Request): boolean {
        const address = req.socket.remoteAddress?.replace(/^::ffff:/, '');
        return address === '127.0.0.1' || address === '::1';
    }
}
