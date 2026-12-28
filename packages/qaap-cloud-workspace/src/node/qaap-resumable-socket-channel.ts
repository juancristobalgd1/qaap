// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { Socket } from 'socket.io';
import { injectable } from '@theia/core/shared/inversify';
import { WriteBuffer } from '@theia/core/lib/common/message-rpc';
import { Uint8ArrayWriteBuffer } from '@theia/core/lib/common/message-rpc/uint8-array-message-buffer';
import { Disposable } from '@theia/core/lib/common/disposable';
import { ReconnectableSocketChannel } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { QAAP_RPC_ACK_EVENT, QaapRpcMessageLog } from '@theia/qaap-shared-core/lib/common/qaap-rpc-message-log';

/** The backend end of `QaapResumableWebSocketConnectionSource`: keeps every message until the page confirms it. */
@injectable()
export class QaapResumableSocketChannel extends ReconnectableSocketChannel {

    protected readonly log = new QaapRpcMessageLog();

    /** RPC messages of the page handled so far. */
    get received(): number {
        return this.log.received;
    }

    canResumeFrom(received: unknown): received is number {
        return this.log.canResumeFrom(received);
    }

    override connect(socket: Socket): void {
        super.connect(socket);
        const onMessage = (data: Uint8Array): void => {
            const received = this.log.receive(data.byteLength);
            if (received !== undefined) {
                socket.emit(QAAP_RPC_ACK_EVENT, received);
            }
        };
        const onAcknowledged = (count: number): void => this.log.acknowledge(count);
        socket.on('message', onMessage);
        socket.on(QAAP_RPC_ACK_EVENT, onAcknowledged);
        this.disposables.push(Disposable.create(() => {
            socket.off('message', onMessage);
            socket.off(QAAP_RPC_ACK_EVENT, onAcknowledged);
        }));
    }

    /** Moves the connection to a new socket and repeats what the page did not get. */
    resume(socket: Socket, received: number): void {
        const previous = this.socket;
        this.connect(socket);
        this.log.resumeFrom(received).forEach(message => socket.send(message));
        if (previous !== socket) {
            // Half-open: the page moved on (another network) before this side noticed.
            previous?.disconnect(true);
        }
    }

    override getWriteBuffer(): WriteBuffer {
        const writeBuffer = new Uint8ArrayWriteBuffer();
        writeBuffer.onCommit(message => {
            const socket = this.socket?.connected ? this.socket : undefined;
            this.log.append(message, !!socket);
            socket?.send(message);
        });
        return writeBuffer;
    }
}
