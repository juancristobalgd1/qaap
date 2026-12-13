// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import * as https from 'https';
import { performance } from 'perf_hooks';
import { injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { QaapWriterLockTiming } from './qaap-writer-lock-timing';

export type QaapBackendLifecycleState = 'starting' | 'serving' | 'stopping';

/**
 * Tracks whether this backend is accepting traffic. On shutdown (SIGTERM) it stops accepting new
 * connections right away, so a reverse proxy sees a refused connection (and retries) instead of a
 * connection that is accepted and then dropped when the process exits.
 *
 * `onStop` is synchronous and idempotent: it does not close SQLite (the exit hook does) and does not wait
 * for in-flight requests. Set `QAAP_CLOSE_LISTENER_ON_STOP=0` to keep the listener open until exit.
 */
@injectable()
export class QaapBackendLifecycle implements BackendApplicationContribution {

    protected currentState: QaapBackendLifecycleState = 'starting';
    protected server: http.Server | https.Server | undefined;

    protected readonly servingEmitter = new Emitter<void>();
    /** Fires once, right after the state becomes `serving`. */
    readonly onDidServe: Event<void> = this.servingEmitter.event;

    get state(): QaapBackendLifecycleState {
        return this.currentState;
    }

    onStart(server: http.Server | https.Server): void {
        this.server = server;
        this.currentState = 'serving';
        console.info(`[qaap-lifecycle] serving at ${new Date().toISOString()} after ${Math.round(process.uptime() * 1000)} ms`);
        const acquiredAt = QaapWriterLockTiming.acquiredAt;
        if (acquiredAt !== undefined) {
            console.info(`[qaap-lifecycle] serving ${Math.round(performance.now() - acquiredAt)} ms after writer lock`);
        }
        this.servingEmitter.fire();
    }

    /**
     * Runs `task` on a later tick once the backend serves: at once (still asynchronously) if it already does,
     * otherwise after `onDidServe`. Nothing runs when the backend stops before it ever serves.
     */
    runWhenServing(task: () => void): void {
        if (this.currentState === 'serving') {
            setTimeout(task, 0);
            return;
        }
        if (this.currentState !== 'starting') {
            return;
        }
        const subscription = this.onDidServe(() => {
            subscription.dispose();
            setTimeout(task, 0);
        });
    }

    onStop(): void {
        if (this.currentState === 'stopping') {
            return;
        }
        this.currentState = 'stopping';
        console.info(`[qaap-lifecycle] stopping at ${new Date().toISOString()}`);
        if (process.env.QAAP_CLOSE_LISTENER_ON_STOP?.trim() === '0') {
            return;
        }
        const server = this.server;
        if (!server) {
            return;
        }
        try {
            // Stops accepting new connections; established ones finish or die with the process.
            server.close();
            // Node >= 18.2; drops keep-alive sockets with no request in flight.
            server.closeIdleConnections?.();
        } catch (error) {
            console.warn('[qaap-lifecycle] Could not close the listener:', error instanceof Error ? error.message : String(error));
        }
    }
}
