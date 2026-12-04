// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendRemoteService } from '@theia/core/lib/node/remote/backend-remote-service';
import { RemoteConnectionService } from '@theia/remote/lib/electron-node/remote-connection-service';

/** `http://localhost:<port>` or `http://127.0.0.1:<port>`: a page served from a loopback port. */
const LOOPBACK_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})$/;

/**
 * Tells the desktop's own window from the window of an SSH server in the requests that reach the desktop's local backend.
 *
 * The JavaScript of an SSH window is served by the REMOTE backend, so a compromised server (or anyone who can change the
 * bundle on it) runs code in a window that holds the Electron security-token cookie. The cookie is not enough to trust such
 * a window; its `Origin` is what tells it apart, and the browser sets that header: the page cannot choose it.
 *
 * Only these requests are the desktop's own window (everything else is treated as a remote window, which is the safe side):
 * - no `Origin` at all AND no sign of another origin: a request that is not a cross-origin browser request (the agents' own HTTP clients and
 *   scripts send no browser headers; the window's own GETs and navigations are `Sec-Fetch-Site: same-origin` or `none`), which still needs the cookie;
 * - `file://`: Theia's own Electron window;
 * - `http://localhost:<port>` of the very backend that answers: the window Qaap loads from its backend's origin.
 *
 * `Origin: null` is NOT the desktop's window: Qaap's windows never have it, and a page can create one at will (a sandboxed
 * `iframe`), which would otherwise be a way around the origin check.
 *
 * A plain GET (a script, an image, a navigation) carries no `Origin`, so "no Origin" alone would let a page of an SSH server read the
 * local backend's pages and routes with the cookie the browser attaches. The browser also sets `Sec-Fetch-Site` on those, and a page cannot change
 * it: `same-site` (another port of `localhost`, which is what an SSH window is) and `cross-site` make a request without `Origin` a
 * remote window's. What stays unclassifiable is a request with neither header: it is not from a browser at all (a browser always sends
 * `Sec-Fetch-Site` to `localhost`, a potentially trustworthy origin), so it is a program on this computer, which can read the cookie file anyway.
 */
@injectable()
export class QaapRemoteWindowOrigin {

    @inject(RemoteConnectionService)
    protected readonly remoteConnections: RemoteConnectionService;

    @inject(BackendRemoteService)
    protected readonly backendRemoteService: BackendRemoteService;

    /**
     * `true` when the request does not come from the desktop's own window (see the class comment). Always `false` on the
     * backend that runs ON an SSH server: every window it serves is a "remote window" there, and what protects that backend
     * is its connection token (`QaapRemoteConnectionGuard`), not this list.
     */
    isRemoteWindowRequest(request: http.IncomingMessage): boolean {
        if (this.backendRemoteService.isRemoteServer()) {
            return false;
        }
        const origin = request.headers.origin;
        if (origin === undefined) {
            const site = request.headers['sec-fetch-site'];
            return site !== undefined && site !== 'same-origin' && site !== 'none';
        }
        if (typeof origin !== 'string') {
            return true;
        }
        if (origin === 'file://') {
            return false;
        }
        const port = this.loopbackOriginPort(origin);
        return port === undefined || port !== request.socket?.localPort;
    }

    /**
     * The tunnel port of the window a request comes from, when its `Origin` is the page of a LIVE SSH connection
     * (`http://localhost:<tunnel port>`); `undefined` for any other request.
     */
    tunnelPortOf(request: http.IncomingMessage): number | undefined {
        const origin = request.headers.origin;
        const port = typeof origin === 'string' ? this.loopbackOriginPort(origin) : undefined;
        return port !== undefined && this.remoteConnections.getConnectionFromPort(port) ? port : undefined;
    }

    protected loopbackOriginPort(origin: string): number | undefined {
        const match = LOOPBACK_ORIGIN.exec(origin);
        return match ? Number(match[1]) : undefined;
    }
}
