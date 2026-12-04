// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { Socket } from 'socket.io';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ReconnectableSocketChannel } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';

/**
 * The main channel of one window, remembering what kind of window opened it (see {@link QaapRemoteWindowOrigin}). Theia hands
 * the channel, not the socket, to the code that routes service paths, so the origin of the socket is recorded here.
 *
 * A channel never changes kind: a socket of another kind that tries to take it over (the reconnect of a `frontEndId`) is
 * dropped. The id is random, so this only matters to a window that learned another window's id.
 */
@injectable()
export class QaapReconnectableSocketChannel extends ReconnectableSocketChannel {

    @inject(QaapRemoteWindowOrigin)
    protected readonly windowOrigin: QaapRemoteWindowOrigin;

    protected remoteWindow: boolean | undefined;
    protected tunnelPort: number | undefined;

    /** `true` when the window behind this channel is the window of an SSH server: it may open only the allowed services. */
    get isRemoteWindow(): boolean {
        // Until a socket connects nothing is known, and nothing is trusted.
        return this.remoteWindow !== false;
    }

    /** The tunnel port of the SSH connection whose window opened this channel, when it is one. */
    get remoteWindowTunnelPort(): number | undefined {
        return this.tunnelPort;
    }

    override connect(socket: Socket): void {
        const remoteWindow = this.windowOrigin.isRemoteWindowRequest(socket.request);
        if (this.remoteWindow !== undefined && this.remoteWindow !== remoteWindow) {
            socket.disconnect(true);
            return;
        }
        this.remoteWindow = remoteWindow;
        this.tunnelPort ??= remoteWindow ? this.windowOrigin.tunnelPortOf(socket.request) : undefined;
        super.connect(socket);
    }
}
