// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { Socket } from 'socket.io';
import { injectable } from '@theia/core/shared/inversify';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import type { Channel } from '@theia/core/lib/common/message-rpc';
import { ConnectionManagementMessages } from '@theia/core/lib/common/messaging/connection-management';
import { ReconnectableSocketChannel, WebsocketFrontendConnectionService } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { QAAP_RPC_RESUME_VERSION } from '@theia/qaap-shared-core/lib/common/qaap-rpc-message-log';
import { QaapResumableSocketChannel } from './qaap-resumable-socket-channel';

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
 *
 * A page that announces it can resume (`QaapResumableWebSocketConnectionSource`) gets a {@link QaapResumableSocketChannel}, so a
 * cut socket loses no RPC message. Any other page keeps Theia's channel, and so does the desktop app, whose channel class
 * carries the guard of its SSH windows.
 */
@injectable()
export class QaapWebsocketFrontendConnectionService extends WebsocketFrontendConnectionService {

    protected readonly currentSockets = new WeakMap<ReconnectableSocketChannel, Socket>();

    protected override async handleConnection(socket: Socket, channelCreatedHandler: (channel: Channel) => void): Promise<void> {
        socket.once(ConnectionManagementMessages.INITIAL_CONNECT, (frontEndId: string, version?: number) => {
            socket.removeAllListeners(ConnectionManagementMessages.RECONNECT);
            if (this.connectionsByFrontend.has(frontEndId)) {
                this.closeConnection(frontEndId, 'reconnecting same front end');
            }
            const resumes = version === QAAP_RPC_RESUME_VERSION && this.canResume();
            const channel = resumes ? this.createResumableConnection(socket, frontEndId) : this.createConnection(socket, frontEndId);
            this.handleSocketDisconnect(socket, channel, frontEndId);
            channelCreatedHandler(channel);
            if (resumes) {
                socket.emit(ConnectionManagementMessages.INITIAL_CONNECT, QAAP_RPC_RESUME_VERSION);
            } else {
                socket.emit(ConnectionManagementMessages.INITIAL_CONNECT);
            }
        });
        socket.once(ConnectionManagementMessages.RECONNECT, (frontEndId: string, received?: number) => {
            socket.removeAllListeners(ConnectionManagementMessages.INITIAL_CONNECT);
            const channel = this.connectionsByFrontend.get(frontEndId);
            const resumable = channel instanceof QaapResumableSocketChannel ? channel : undefined;
            if (!channel || (resumable && !resumable.canResumeFrom(received))) {
                console.info(`Reconnecting failed for ${frontEndId}`);
                if (channel) {
                    this.closeConnection(frontEndId, 'messages lost');
                }
                socket.emit(ConnectionManagementMessages.RECONNECT, false);
                return;
            }
            console.info(`Reconnecting to front end ${frontEndId}`);
            // First, so the socket being replaced is no longer the current one when it closes.
            this.handleSocketDisconnect(socket, channel, frontEndId);
            if (resumable) {
                socket.emit(ConnectionManagementMessages.RECONNECT, true, resumable.received);
                resumable.resume(socket, received!);
            } else {
                socket.emit(ConnectionManagementMessages.RECONNECT, true);
                channel.connect(socket);
            }
            clearTimeout(this.closeTimeouts.get(frontEndId));
            this.closeTimeouts.delete(frontEndId);
        });
    }

    protected canResume(): boolean {
        return !environment.electron.is();
    }

    protected createResumableConnection(socket: Socket, frontEndId: string): QaapResumableSocketChannel {
        console.info(`creating connection for ${frontEndId}`);
        const channel = this.container.get(QaapResumableSocketChannel);
        channel.connect(socket);
        this.connectionsByFrontend.set(frontEndId, channel);
        return channel;
    }

    /** The late `disconnect` of a socket this connection already left must not take the current socket down. */
    override handleSocketDisconnect(socket: Socket, channel: ReconnectableSocketChannel, frontEndId: string): void {
        this.currentSockets.set(channel, socket);
        const current = {
            on: (event: string, listener: (reason: string) => void) => socket.on(event, (reason: string) => {
                if (this.connectionsByFrontend.get(frontEndId) === channel && this.currentSockets.get(channel) === socket) {
                    listener(reason);
                }
            })
        };
        super.handleSocketDisconnect(current as unknown as Socket, channel, frontEndId);
    }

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
}
