// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, interfaces } from '@theia/core/shared/inversify';
import { WebSocketConnectionSource } from '@theia/core/lib/browser/messaging/ws-connection-source';
import { ConnectionManagementMessages } from '@theia/core/lib/common/messaging/connection-management';
import { AbstractChannel, ForwardingChannel } from '@theia/core/lib/common/message-rpc/channel';
import { Uint8ArrayReadBuffer, Uint8ArrayWriteBuffer } from '@theia/core/lib/common/message-rpc/uint8-array-message-buffer';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { QAAP_RPC_ACK_EVENT, QAAP_RPC_RESUME_VERSION, QaapRpcMessageLog } from '../common/qaap-rpc-message-log';

/** Fired on `window` right before the page reloads because its backend is gone. */
export const QAAP_FORCED_RELOAD_EVENT = 'qaap-forced-reload';

/**
 * Theia's connection to the backend, resumed after a cut without losing messages.
 *
 * Upstream loses RPC messages when the socket drops: the ones written while it was down leave as ONE frame of which the
 * backend reads only the first message, and the ones written before the browser noticed the cut are gone. A lost request
 * is never answered, so the editor stopped saving and opening files until a reload. Here every message is kept until the
 * backend confirms it (see {@link QaapRpcMessageLog}) and repeated after the reconnect.
 *
 * With a backend that does not resume, only the messages written while disconnected are kept, and sent one by one.
 */
@injectable()
export class QaapResumableWebSocketConnectionSource extends WebSocketConnectionSource {

    protected log = new QaapRpcMessageLog();
    protected backendResumes = false;
    /** From the socket's reconnect until the backend says what it is missing: nothing may overtake the repeated messages. */
    protected resuming = false;
    protected reconnectListener: ((hasConnection: boolean, received?: number) => void) | undefined;

    protected override negotiateInitialConnect(): void {
        const listener = (version?: number): void => {
            this.socket.off(ConnectionManagementMessages.INITIAL_CONNECT, listener);
            // After `startOver` the socket's `connect` also asked to reconnect; this answer replaces that one.
            this.stopResuming();
            this.backendResumes = version === QAAP_RPC_RESUME_VERSION;
            this.connectNewChannel();
        };
        this.socket.on(ConnectionManagementMessages.INITIAL_CONNECT, listener);
        this.socket.emit(ConnectionManagementMessages.INITIAL_CONNECT, this.frontendIdProvider.getId(), QAAP_RPC_RESUME_VERSION);
    }

    protected override negogiateReconnect(): void {
        this.stopResuming();
        this.resuming = true;
        const listener = this.reconnectListener = (hasConnection: boolean, received?: number): void => {
            this.stopResuming();
            const known = this.backendResumes ? received : 0;
            if (hasConnection && this.log.canResumeFrom(known)) {
                const repeated = this.log.resumeFrom(known);
                console.info(`reconnect succeeded on ${this.socket.id}, repeating ${repeated.length} messages`);
                repeated.forEach(message => this.socket.send(message));
                this.forgetSentWithoutConfirmation(repeated.length);
            } else {
                this.startOver();
            }
        };
        this.socket.on(ConnectionManagementMessages.RECONNECT, listener);
        console.info(`sending reconnect on ${this.socket.id}`);
        this.socket.emit(ConnectionManagementMessages.RECONNECT, this.frontendIdProvider.getId(), this.log.received);
    }

    /** The backend no longer has this connection: same as upstream. */
    protected startOver(): void {
        if (FrontendApplicationConfigProvider.get().reloadOnReconnect) {
            // Whoever holds unsaved text can keep it first, and then spare the user the browser's "Leave site?" question.
            window.dispatchEvent(new Event(QAAP_FORCED_RELOAD_EVENT));
            window.location.reload();
            return;
        }
        console.info(`reconnect failed on ${this.socket.id}`);
        this.currentChannel.onCloseEmitter.fire({ reason: 'reconnecting channel' });
        this.currentChannel.close();
        this.socket.disconnect();
        this.socket.connect();
        this.negotiateInitialConnect();
    }

    /** A cut during the negotiation must not leave its listener behind for the next one. */
    protected stopResuming(): void {
        this.resuming = false;
        if (this.reconnectListener) {
            this.socket.off(ConnectionManagementMessages.RECONNECT, this.reconnectListener);
            this.reconnectListener = undefined;
        }
    }

    protected override createChannel(): AbstractChannel {
        const socket = this.socket;
        const log = this.log = new QaapRpcMessageLog();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const onMessage = (data: any): void => {
            this.onIncomingMessageActivityEmitter.fire();
            // In the browser Socket.IO delivers binary messages as ArrayBuffers.
            const buffer: Uint8Array = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
            const received = log.receive(buffer.byteLength);
            this.currentChannel?.onMessageEmitter.fire(() => new Uint8ArrayReadBuffer(buffer));
            if (received !== undefined && this.backendResumes) {
                socket.emit(QAAP_RPC_ACK_EVENT, received);
            }
        };
        const onAcknowledged = (count: number): void => log.acknowledge(count);
        socket.on('message', onMessage);
        socket.on(QAAP_RPC_ACK_EVENT, onAcknowledged);
        return new ForwardingChannel('any', () => {
            socket.off('message', onMessage);
            socket.off(QAAP_RPC_ACK_EVENT, onAcknowledged);
        }, () => {
            const result = new Uint8ArrayWriteBuffer();
            result.onCommit(message => {
                const send = socket.connected && !this.resuming;
                log.append(message, send);
                if (send) {
                    socket.send(message);
                    this.forgetSentWithoutConfirmation(1);
                }
            });
            return result;
        });
    }

    /** A backend that never confirms anything: do not keep what was sent. */
    protected forgetSentWithoutConfirmation(count: number): void {
        if (!this.backendResumes) {
            this.log.forgetFirst(count);
        }
    }
}

export namespace QaapResumableWebSocketConnectionSource {
    /** Browser app only: the desktop app reaches its backend over loopback, through its own connection source. */
    export function rebindInBrowser(rebind: interfaces.Rebind): void {
        if (!environment.electron.is()) {
            rebind(WebSocketConnectionSource).to(QaapResumableWebSocketConnectionSource).inSingletonScope();
        }
    }
}
