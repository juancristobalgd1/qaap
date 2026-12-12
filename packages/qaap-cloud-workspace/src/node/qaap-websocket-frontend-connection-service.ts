// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { WebsocketFrontendConnectionService } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';

/**
 * Frees the connection context of a page that went away (reload, tab closed) at once instead of after the
 * `frontendConnectionTimeout` grace (10 min in the browser app, so a phone in the background can come back).
 *
 * Every page load gets a new frontend id, so the context of the page it replaced is never reconnected: until the
 * grace runs out it keeps its plugin host and that host's language servers alive. In a tenant container (whose
 * PidsLimit counts threads) a few reloads were enough to exhaust it (QA, Dec 2026).
 *
 * Upstream `markForClose` only records the id and closes on the NEXT socket disconnect. The page's unload signal
 * (`pagehide` beacon, see `QaapFrontendConnectionReleaseEndpoint`) races the socket close, so it may arrive when the
 * socket has already dropped and the grace timer is armed: then nothing would ever consume the mark. Close such an
 * already-disconnected context right away; a context still connected keeps the upstream behaviour (closed as soon as
 * its socket disconnects). A genuinely disconnected client that never sent the signal keeps the full grace.
 */
@injectable()
export class QaapWebsocketFrontendConnectionService extends WebsocketFrontendConnectionService {

    override markForClose(frontEndId: string): void {
        if (!this.connectionsByFrontend.has(frontEndId)) {
            // Already closed (or never opened here): a mark would only linger in the set.
            return;
        }
        if (this.closeTimeouts.has(frontEndId)) {
            // Disconnected and waiting out the reconnect grace: the page is gone, free it now.
            this.channelsMarkedForClose.delete(frontEndId);
            this.closeConnection(frontEndId, 'frontend unloaded');
            return;
        }
        super.markForClose(frontEndId);
    }

    /** True while a connection context for `frontEndId` exists (connected or within its reconnect grace). */
    hasConnection(frontEndId: string): boolean {
        return this.connectionsByFrontend.has(frontEndId);
    }

    /** Includes disconnected contexts still held for the reconnect grace; safe drain must wait for these too. */
    getTrackedConnectionCount(): number {
        return this.connectionsByFrontend.size;
    }
}
