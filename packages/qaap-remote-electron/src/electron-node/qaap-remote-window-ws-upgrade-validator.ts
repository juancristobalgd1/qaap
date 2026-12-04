// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { inject, injectable } from '@theia/core/shared/inversify';
import { WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';

/**
 * A window of an SSH server may open exactly one WebSocket to the desktop's local backend: Theia's Socket.IO (`/socket.io`), which then
 * carries only the services of `QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS`. Any other upgrade is refused before a handler is reached.
 *
 * Qaap adds raw WebSocket listeners next to Socket.IO (the agent task and conversation streams, the preview proxy). Those answer for
 * every caller of the desktop's loopback port, and the JavaScript of an SSH window is a caller: from the page of a hostile server,
 * `new WebSocket('ws://localhost:<local port>/qaap/api/agent-conversations/ws')` carries the Electron token cookie and would read
 * and cancel every agent of the desktop. Those listeners ask the validators (`QaapRawWebSocketUpgradeGate`); this is the one that says no.
 *
 * Which window sent the upgrade is decided by its `Origin` (`QaapRemoteWindowOrigin`), which the browser sets and a page cannot choose.
 * On the backend that runs ON an SSH server nothing is a remote window (its connection token guards it instead), so this allows everything there.
 */
@injectable()
export class QaapRemoteWindowWsUpgradeValidator implements WsRequestValidatorContribution {

    @inject(QaapRemoteWindowOrigin)
    protected readonly windowOrigin: QaapRemoteWindowOrigin;

    allowWsUpgrade(request: http.IncomingMessage): boolean {
        if (!this.windowOrigin.isRemoteWindowRequest(request)) {
            return true;
        }
        return this.isSocketIoPath(request.url);
    }

    /** `/socket.io` or `/socket.io/`, after the URL parser resolved dot segments and dropped the query: no prefix, no `..` detour. */
    protected isSocketIoPath(url: string | undefined): boolean {
        try {
            const pathname = new URL(url ?? '', 'http://localhost').pathname;
            return pathname === '/socket.io' || pathname === '/socket.io/';
        } catch {
            return false;
        }
    }
}
