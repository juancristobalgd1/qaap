// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Sent with Theia's `initialConnect` by both sides that can resume a cut RPC socket without losing messages. */
export const QAAP_RPC_RESUME_VERSION = 1;
/** Socket.IO event with the number of RPC messages received so far, so the sender can forget them. */
export const QAAP_RPC_ACK_EVENT = 'qaap-rpc-ack';

/**
 * One side of a Theia RPC connection that outlives its socket. Socket.IO delivers in order, so a count is enough: the
 * receiver reports how many messages it handled, and after a reconnect the sender repeats exactly the ones after it,
 * whether they were written while the socket was down or into a socket that was already dead.
 */
export class QaapRpcMessageLog {

    /** Written while disconnected and not sent yet. Beyond this the writer gets an error, as in Theia. */
    static readonly MAX_UNSENT_BYTES = 4 * 1024 * 1024;
    /** Sent but not confirmed. Beyond this the oldest are forgotten and a resume that needs them is refused. */
    static readonly MAX_UNCONFIRMED_BYTES = 32 * 1024 * 1024;
    protected static readonly ACK_EVERY_MESSAGES = 64;
    protected static readonly ACK_EVERY_BYTES = 256 * 1024;

    protected entries: Uint8Array[] = [];
    protected bytes = 0;
    protected unsentBytes = 0;
    /** Messages of this connection that are no longer in {@link entries}. */
    protected forgotten = 0;
    protected receivedMessages = 0;
    protected unreportedMessages = 0;
    protected unreportedBytes = 0;

    /** RPC messages handled so far on this connection. */
    get received(): number {
        return this.receivedMessages;
    }

    append(message: Uint8Array, sent: boolean): void {
        if (!sent) {
            if (this.unsentBytes + message.byteLength > QaapRpcMessageLog.MAX_UNSENT_BYTES) {
                throw new Error(`Max disconnected buffer size exceeded by adding ${message.byteLength} bytes`);
            }
            this.unsentBytes += message.byteLength;
        }
        this.entries.push(message);
        this.bytes += message.byteLength;
        let excess = 0;
        while (sent && this.bytes > QaapRpcMessageLog.MAX_UNCONFIRMED_BYTES && excess < this.entries.length - 1) {
            this.bytes -= this.entries[excess++].byteLength;
        }
        this.drop(excess);
    }

    /** The other side handled the first `count` messages. */
    acknowledge(count: number): void {
        const confirmed = Math.min(count - this.forgotten, this.entries.length);
        for (let index = 0; index < confirmed; index++) {
            this.bytes -= this.entries[index].byteLength;
        }
        this.drop(confirmed);
    }

    /** Whether everything after the first `count` messages is still here. */
    canResumeFrom(count: unknown): count is number {
        return typeof count === 'number' && Number.isInteger(count) && count >= this.forgotten && count <= this.forgotten + this.entries.length;
    }

    /** The messages after the first `count`, to send again in this order; they count as sent from now on. */
    resumeFrom(count: number): readonly Uint8Array[] {
        this.acknowledge(count);
        this.unsentBytes = 0;
        return this.entries.slice();
    }

    /** Counts a received message; returns the count to report to the sender when a report is due. */
    receive(byteLength: number): number | undefined {
        this.receivedMessages++;
        this.unreportedMessages++;
        this.unreportedBytes += byteLength;
        if (this.unreportedMessages < QaapRpcMessageLog.ACK_EVERY_MESSAGES && this.unreportedBytes < QaapRpcMessageLog.ACK_EVERY_BYTES) {
            return undefined;
        }
        this.unreportedMessages = 0;
        this.unreportedBytes = 0;
        return this.receivedMessages;
    }

    /** For a peer that never confirms: forgets the oldest `count` messages and starts counting from the next one. */
    forgetFirst(count: number): void {
        this.acknowledge(this.forgotten + count);
        this.forgotten = 0;
    }

    protected drop(count: number): void {
        if (count > 0) {
            this.entries.splice(0, count);
            this.forgotten += count;
        }
    }
}
