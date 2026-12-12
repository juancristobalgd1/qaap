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
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { json } from 'body-parser';
import * as crypto from 'node:crypto';

interface QaapTrackedFrontendConnections {
    getTrackedConnectionCount(): number;
}

/** Local-only evidence for an operator-run isolated drain. Disabled unless explicitly enabled per instance. */
@injectable()
export class QaapBlueGreenDrainStatusEndpoint implements BackendApplicationContribution {

    @inject(QaapAgentTaskRunner)
    protected readonly taskRunner: QaapAgentTaskRunner;

    @inject(QaapAgentConversationStore)
    protected readonly conversationStore: QaapAgentConversationStore;

    @inject(QaapServerActivity)
    protected readonly activity: QaapServerActivity;

    @inject(WebsocketFrontendConnectionService)
    protected readonly connections: WebsocketFrontendConnectionService;

    protected fenceOperation: string | undefined;
    protected admissionToken: string | undefined;
    protected drainBaseline: { finishedTasks: number } | undefined;

    configure(app: Application): void {
        if (process.env.QAAP_BG_ENABLE_DRAIN_STATUS !== '1') {
            return;
        }
        app.get('/qaap/internal/deploy/drain-status', (req, res) => this.handle(req, res));
        // This mutation exists only in runner-created isolated candidates. It is local-only,
        // generation-bound and intentionally does not authorize retirement.
        if (process.env.QAAP_BG_ENABLE_ADMISSION_FENCE === '1') {
            this.admissionToken = process.env.QAAP_BG_ADMISSION_TOKEN?.trim() || undefined;
            delete process.env.QAAP_BG_ADMISSION_TOKEN;
            app.post('/qaap/internal/deploy/admission-fence', json(), (req, res) => this.handleFence(req, res));
        }
    }

    protected handleFence(req: Request, res: Response): void {
        if (!this.isLoopback(req)) {
            res.status(404).end();
            return;
        }
        if (!this.hasAdmissionToken(req)) {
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
            this.taskRunner.setAdmissionClosedForDeploy(true);
            this.taskRunner.setDrainingForDeploy(true);
            this.drainBaseline ??= { finishedTasks: this.drainEvidence().finishedTasks };
        } else {
            if (this.fenceOperation !== body.operationId) {
                res.status(409).json({ error: 'rollback operation does not own the admission fence' });
                return;
            }
            if (this.taskRunner.isDrainingForDeploy()) {
                this.taskRunner.setDrainingForDeploy(false);
            }
            this.taskRunner.setAdmissionClosedForDeploy(false);
            this.conversationStore.resumePendingMessagesAfterDeployRollback();
            this.drainBaseline = undefined;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ready: true, build, generation, operationId: this.fenceOperation,
            fenced: this.taskRunner.isAdmissionClosedForDeploy(), scope: 'agent-task-runner-and-conversations' });
    }

    protected handle(req: Request, res: Response): void {
        if (!this.isLoopback(req)) {
            res.status(404).end();
            return;
        }
        const activity = this.activity.snapshot(req.socket);
        const activeTurns = activity.observedActiveTurns;
        const evidence = this.drainEvidence();
        const baseline = this.drainBaseline;
        const build = getQaapBuildIdentity();
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            ready: true,
            ...(build ? { build } : {}),
            generation: process.env.QAAP_BG_GENERATION,
            admissionFence: this.taskRunner.isAdmissionClosedForDeploy(),
            fenceOperation: this.fenceOperation,
            fenceScope: 'agent-task-runner-and-conversations',
            activeConnections: activity.activeConnections,
            activeRequests: activity.activeRequests,
            frontendConnections: (this.connections as WebsocketFrontendConnectionService & QaapTrackedFrontendConnections).getTrackedConnectionCount(),
            activeTurns,
            turnScope: activity.turnScope,
            turnCoverage: activity.turnSourceCoverage,
            drainEvidence: {
                finishedTasksSinceFence: baseline ? Math.max(0, evidence.finishedTasks - baseline.finishedTasks) : undefined,
                pendingConversationSaves: evidence.pendingConversationSaves,
                persistFailed: evidence.persistFailed,
                complete: evidence.complete,
            },
            retirementAuthorized: false,
        });
    }

    protected drainEvidence(): { finishedTasks: number; pendingConversationSaves: number | undefined; persistFailed: boolean | undefined; complete: boolean } {
        const tasks = (this.taskRunner as QaapAgentTaskRunner & { tasks?: Map<string, { state?: string }> }).tasks;
        const finishedTasks = tasks ? [...tasks.values()].filter(task => task.state !== 'running' && task.state !== 'queued').length : 0;
        const store = this.conversationStore as QaapAgentConversationStore & {
            persistTimer?: ReturnType<typeof setTimeout>;
            persistInFlightCount?: number;
            conversations?: { pendingWrites(): { upserts: readonly unknown[]; deletes: readonly unknown[] } };
            conversationWriteFailed?: boolean;
        };
        let pendingConversationSaves: number | undefined;
        try {
            const writes = store.conversations?.pendingWrites();
            if (writes) {
                pendingConversationSaves = writes.upserts.length + writes.deletes.length
                    + (store.persistTimer !== undefined ? 1 : 0) + (store.persistInFlightCount ?? 0);
            }
        } catch {
            pendingConversationSaves = undefined;
        }
        return {
            finishedTasks,
            pendingConversationSaves,
            persistFailed: typeof store.conversationWriteFailed === 'boolean' ? store.conversationWriteFailed : undefined,
            complete: tasks !== undefined && pendingConversationSaves !== undefined && typeof store.conversationWriteFailed === 'boolean',
        };
    }

    protected isLoopback(req: Request): boolean {
        if (req.headers && (Object.keys(req.headers).some(header => header.startsWith('x-forwarded-'))
            || req.headers.forwarded || req.headers['x-real-ip'])) {
            return false;
        }
        const address = req.socket.remoteAddress?.replace(/^::ffff:/, '');
        return address === '127.0.0.1' || address === '::1';
    }

    protected hasAdmissionToken(req: Request): boolean {
        const expected = this.admissionToken;
        const presented = req.headers?.['x-qaap-admission-token'];
        if (!expected || typeof presented !== 'string') {
            return false;
        }
        const expectedBytes = Buffer.from(expected, 'utf8');
        const presentedBytes = Buffer.from(presented.trim(), 'utf8');
        return expectedBytes.length === presentedBytes.length
            && crypto.timingSafeEqual(expectedBytes, presentedBytes);
    }
}
