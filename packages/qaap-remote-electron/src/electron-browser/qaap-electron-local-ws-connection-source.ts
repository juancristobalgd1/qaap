// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { ElectronLocalWebSocketConnectionSource } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { io } from 'socket.io-client';

/**
 * The channel a remote window (served from `http://localhost:<tunnel port>`) opens to the desktop app's local backend
 * (`http://localhost:<localPort>`). Socket.IO starts with HTTP polling, which is a cross-origin XHR here: it carries no
 * cookie, so the Electron security token is missing and the backend answers 403 (seen as a CORS error). A WebSocket
 * handshake to the same site sends the cookie, so this channel uses the WebSocket transport only.
 */
@injectable()
export class QaapElectronLocalWebSocketConnectionSource extends ElectronLocalWebSocketConnectionSource {

    protected override createWebSocket(url: string): ElectronLocalWebSocketConnectionSource['socket'] {
        return io(url, {
            path: this.createSocketIoPath(url),
            transports: ['websocket'],
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 10000,
            reconnectionAttempts: Infinity
        }) as unknown as ElectronLocalWebSocketConnectionSource['socket'];
    }
}
