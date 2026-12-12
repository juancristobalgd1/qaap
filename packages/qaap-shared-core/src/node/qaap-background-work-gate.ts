// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { QaapBackendLifecycle } from './qaap-backend-lifecycle';

/**
 * The single answer to "may a background loop start NEW external work right now?".
 *
 * It is false while the deploy drain is active (the deploy script drains agent turns before it replaces the
 * container) and once the backend lifecycle is `stopping` (SIGTERM). Loops that poll on a timer (routines, jobs,
 * pull-request watches, outbox drainers, delegation) consult it at the top of a tick and start nothing while it
 * is false; work already in flight is never touched. Anything skipped is picked up by a later tick, by the
 * restarted process (queues and `lastRunAt` are persisted) or by {@link onDidResume} when a drain ends without a restart.
 */
@injectable()
export class QaapBackgroundWorkGate {

    @inject(QaapBackendLifecycle) @optional()
    protected readonly lifecycle: QaapBackendLifecycle | undefined;

    protected deployDraining = false;
    protected readonly onDidResumeEmitter = new Emitter<void>();

    /** Fires when the deploy drain ends while the backend keeps serving (a deploy that aborted or timed out). */
    readonly onDidResume: Event<void> = this.onDidResumeEmitter.event;

    /** Called by the task runner whenever the deploy drain is switched on or off. */
    setDeployDraining(draining: boolean): void {
        if (this.deployDraining === draining) {
            return;
        }
        this.deployDraining = draining;
        if (!draining && !this.isStopping()) {
            this.onDidResumeEmitter.fire();
        }
    }

    isDeployDraining(): boolean {
        return this.deployDraining;
    }

    isStopping(): boolean {
        return this.lifecycle?.state === 'stopping';
    }

    /** Draining for a deploy, or shutting down: connections should not be kept alive and no new work should start. */
    isWindingDown(): boolean {
        return this.deployDraining || this.isStopping();
    }

    /**
     * While winding down, makes the response end its keep-alive connection (`Connection: close`) so the reverse
     * proxy never writes a POST onto a socket that is about to die. Idempotent; a no-op in normal operation.
     */
    markConnectionCloseIfWindingDown(res: http.ServerResponse): void {
        if (this.isWindingDown() && !res.headersSent) {
            res.setHeader('Connection', 'close');
        }
    }

    shouldStartNewWork(): boolean {
        return !this.isWindingDown();
    }
}
