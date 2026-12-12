// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import * as https from 'https';
import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapBackgroundWorkGate } from './qaap-background-work-gate';

/**
 * While the deploy drain is active or the backend is stopping, every HTTP response carries `Connection: close`,
 * so keep-alive sockets end after their response and the reverse proxy opens a fresh connection (to the new
 * container) instead of writing a POST onto a socket that is about to die (the proxy only retries GETs once a
 * connection exists). Normal operation is untouched.
 *
 * It is a listener prepended on the HTTP server, not an Express middleware: that way it runs before every route
 * regardless of the order in which contributions register theirs. WebSocket upgrades do not go through it.
 * `QaapTenantBackendProxy` removes and re-dispatches every `request` listener, and routes tenant and
 * public-preview traffic itself, so it applies {@link QaapBackgroundWorkGate.markConnectionCloseIfWindingDown}
 * on its own listener too (marking twice is harmless).
 */
@injectable()
export class QaapConnectionCloseContribution implements BackendApplicationContribution {

    @inject(QaapBackgroundWorkGate)
    protected readonly gate: QaapBackgroundWorkGate;

    onStart(server: http.Server | https.Server): void {
        server.prependListener('request', (_req: http.IncomingMessage, res: http.ServerResponse) => this.markClose(res));
    }

    /** Exposed for tests. */
    markClose(res: http.ServerResponse): void {
        this.gate.markConnectionCloseIfWindingDown(res);
    }
}
