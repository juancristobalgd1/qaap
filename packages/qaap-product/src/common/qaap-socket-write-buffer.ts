// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { SocketWriteBuffer } from '@theia/core/lib/common/messaging/socket-write-buffer';
import { WebSocket } from '@theia/core/lib/common/messaging/web-socket-channel';
import { injectable } from '@theia/core/shared/inversify';

/**
 * Qaap keeps disconnected browser frontends reconnectable for ten minutes. Plugin synchronization
 * can legitimately exceed Theia's 100 KiB default during that window, so retain a bounded 4 MiB
 * backlog instead of surfacing repeated uncaught RPC buffer errors after a tab reload.
 *
 * Upstream flushes the backlog as ONE frame, of which the receiver reads only the first message; the rest (a save, a file
 * read) was silently lost. Here every message leaves in its own frame.
 */
@injectable()
export class QaapSocketWriteBuffer extends SocketWriteBuffer {

    static readonly MAX_DISCONNECTED_BUFFER_SIZE = 4 * 1024 * 1024;

    protected override get maxBufferSize(): number {
        return QaapSocketWriteBuffer.MAX_DISCONNECTED_BUFFER_SIZE;
    }

    protected messageEnds: number[] = [];

    override buffer(data: Uint8Array): void {
        super.buffer(data);
        this.messageEnds.push(this.bufferWritePosition);
    }

    override flush(socket: WebSocket): void {
        const backlog = this.disconnectedBuffer;
        const ends = this.messageEnds;
        this.drain();
        if (backlog) {
            ends.forEach((end, index) => socket.send(backlog.slice(index ? ends[index - 1] : 0, end)));
        }
    }

    override drain(): void {
        super.drain();
        this.messageEnds = [];
    }
}
