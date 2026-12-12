// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { injectable } from '@theia/core/shared/inversify';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { inject, optional } from '@theia/core/shared/inversify';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';

export type QaapServerActivityScope = 'local' | 'tenant';

export interface QaapServerActivitySnapshot {
    readonly connectionCoverage: 'observed' | 'unknown';
    readonly activeConnections: number | undefined;
    readonly activeRequests: number | undefined;
    readonly turnCoverage: 'unknown';
    readonly activeTurns: undefined;
    readonly turnScope: QaapServerActivityScope;
    readonly turnSourceCoverage: 'observed' | 'unknown';
    readonly observedActiveTurns: number | undefined;
    readonly safeToRetire: false;
}

/** Internal process-local counters for drain decisions; this deliberately exposes no HTTP API. */
@injectable()
export class QaapServerActivity implements BackendApplicationContribution {

    @inject(QaapAgentTaskRunner) @optional()
    protected readonly taskRunner: QaapAgentTaskRunner | undefined;

    @inject(QaapAgentConversationStore) @optional()
    protected readonly conversationStore: QaapAgentConversationStore | undefined;

    protected readonly sockets = new Set<Socket>();
    protected activeRequests = 0;
    protected attached = false;

    onStart(server: Server): void {
        if (this.attached) {
            return;
        }
        this.attached = true;
        // The Server's connection event is emitted for every TCP socket, including sockets later
        // consumed by an HTTP upgrade. Close is the terminal event for normal close and errors.
        server.on('connection', socket => this.trackSocket(socket));
        server.on('request', (_request, response) => {
            this.activeRequests += 1;
            let settled = false;
            const settle = (): void => {
                if (!settled) {
                    settled = true;
                    this.activeRequests = Math.max(0, this.activeRequests - 1);
                }
            };
            response.once('finish', settle);
            response.once('close', settle);
        });
    }

    snapshot(excludedSocket?: Socket): QaapServerActivitySnapshot {
        const observed = this.attached;
        const excludedConnection = excludedSocket && this.sockets.has(excludedSocket) ? 1 : 0;
        const observedActiveTurns = this.taskRunner
            ? [...this.taskRunner.tasks.values()].filter(task => task.state === 'running' || task.state === 'queued').length
                + (this.conversationStore?.countPendingUserMessagesForDeploy() ?? 0)
            : undefined;
        return {
            connectionCoverage: observed ? 'observed' : 'unknown',
            // A loopback drain-status request excludes its own socket/request from the witness.
            activeConnections: observed ? Math.max(0, this.sockets.size - excludedConnection) : undefined,
            activeRequests: observed ? Math.max(0, this.activeRequests - (excludedSocket ? 1 : 0)) : undefined,
            // Task runner coverage is not a complete witness for every provider/background turn.
            // Report the runner's local count separately, without treating it as complete coverage.
            turnCoverage: 'unknown',
            activeTurns: undefined,
            turnScope: isQaapTenantBackendMode() ? 'tenant' : 'local',
            turnSourceCoverage: this.taskRunner ? 'observed' : 'unknown',
            observedActiveTurns,
            safeToRetire: false,
        };
    }

    protected trackSocket(socket: Socket): void {
        this.sockets.add(socket);
        socket.once('close', () => this.sockets.delete(socket));
    }
}
