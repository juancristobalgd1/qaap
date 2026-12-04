// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ElectronWsOriginValidator } from '@theia/core/lib/electron-node/hosting/electron-ws-origin-validator';
import { RemoteConnectionService } from '@theia/remote/lib/electron-node/remote-connection-service';

/** `http://localhost:<port>` or `http://127.0.0.1:<port>`: the origin of a remote window (its tunnel port). */
const REMOTE_WINDOW_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})$/;

/**
 * The desktop app's local backend. Theia accepts only its own window (`file://`, `null` or no origin), but a window
 * opened on an SSH server is served by the remote backend through a local tunnel (`http://localhost:<tunnel port>`)
 * and still opens a second channel to this backend for the local-only services (user storage, keymaps, the
 * desktop's own file system). Without this the remote window never leaves the `init` state.
 *
 * Only the tunnel port of a LIVE remote connection is accepted, so another page served on localhost is not; the
 * Electron security-token cookie is still required by `ElectronTokenValidator` (a separate validator).
 */
@injectable()
export class QaapElectronWsOriginValidator extends ElectronWsOriginValidator {

    @inject(RemoteConnectionService)
    protected readonly remoteConnections: RemoteConnectionService;

    override allowWsUpgrade(request: http.IncomingMessage): boolean {
        if (super.allowWsUpgrade(request)) {
            return true;
        }
        const origin = request.headers.origin;
        const match = typeof origin === 'string' ? REMOTE_WINDOW_ORIGIN.exec(origin) : undefined;
        return !!match && !!this.remoteConnections.getConnectionFromPort(Number(match[1]));
    }
}
