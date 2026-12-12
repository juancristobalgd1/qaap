// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { injectable } from '@theia/core/shared/inversify';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';

export interface QaapServerActivitySnapshot {
    readonly connectionCoverage: 'observed' | 'unknown';
    readonly activeConnections: number | undefined;
    readonly activeRequests: number | undefined;
    readonly turnCoverage: 'unknown';
    readonly activeTurns: undefined;
    readonly safeToRetire: false;
}

/** Internal process-local counters for drain decisions; this deliberately exposes no HTTP API. */
@injectable()
export class QaapServerActivity implements BackendApplicationContribution {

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

    snapshot(): QaapServerActivitySnapshot {
        const observed = this.attached;
        return {
            connectionCoverage: observed ? 'observed' : 'unknown',
            activeConnections: observed ? this.sockets.size : undefined,
            activeRequests: observed ? this.activeRequests : undefined,
            // Task runner coverage is not a complete witness for every provider/background turn.
            // Keep this explicitly unknown until the runner lifecycle has a proven global hook.
            turnCoverage: 'unknown',
            activeTurns: undefined,
            safeToRetire: false,
        };
    }

    protected trackSocket(socket: Socket): void {
        this.sockets.add(socket);
        socket.once('close', () => this.sockets.delete(socket));
    }
}
