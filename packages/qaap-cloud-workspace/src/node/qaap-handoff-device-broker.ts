// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import {
    QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS,
    QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS,
    type QaapHandoffDeviceRequest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

interface Waiter {
    readonly resolve: (requests: QaapHandoffDeviceRequest[]) => void;
    timer: unknown;
}

/**
 * The control plane's mailbox of "take this conversation" requests per linked desktop (`doc/qaap-move-to-device-handoff.md`).
 * The desktop is behind NAT, so it long-polls: {@link take} answers at once when something is queued, otherwise it holds the
 * poll for up to 25 s. A request is delivered once; a lost delivery is the tenant's timeout, not this class's concern.
 * In memory only: a control-plane restart drops what was queued, and the tenant's timeout restores those conversations.
 */
@injectable()
export class QaapHandoffDeviceBroker {

    protected readonly queues = new Map<string, QaapHandoffDeviceRequest[]>();
    protected readonly waiters = new Map<string, Waiter>();

    protected now(): number {
        return Date.now();
    }

    protected setTimer(job: () => void, ms: number): unknown {
        return setTimeout(job, ms);
    }

    protected clearTimer(timer: unknown): void {
        clearTimeout(timer as ReturnType<typeof setTimeout>);
    }

    protected key(login: string, deviceId: string): string {
        return `${login.toLowerCase()}\u0000${deviceId}`;
    }

    /** Queues requests for a device and wakes its waiting poll. */
    enqueue(login: string, deviceId: string, requests: readonly QaapHandoffDeviceRequest[]): void {
        const key = this.key(login, deviceId);
        const queued = [...this.fresh(this.queues.get(key)), ...requests];
        this.queues.set(key, queued);
        const waiter = this.waiters.get(key);
        if (waiter) {
            this.finish(key, waiter);
        }
    }

    /**
     * The device's long poll: what is queued now, or what arrives within `waitSeconds` (at most 25), or nothing. A newer
     * poll of the same device answers the older one with nothing (the desktop reconnected).
     */
    take(login: string, deviceId: string, waitSeconds: number): Promise<QaapHandoffDeviceRequest[]> {
        const key = this.key(login, deviceId);
        const previous = this.waiters.get(key);
        if (previous) {
            this.finish(key, previous, true);
        }
        const ready = this.drain(key);
        const wait = Math.min(Math.max(Number.isFinite(waitSeconds) ? Math.floor(waitSeconds) : 0, 0), QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS);
        if (ready.length > 0 || wait === 0) {
            return Promise.resolve(ready);
        }
        return new Promise(resolve => {
            const waiter: Waiter = { resolve, timer: undefined };
            waiter.timer = this.setTimer(() => this.finish(key, waiter), wait * 1000);
            this.waiters.set(key, waiter);
        });
    }

    /** Drops the queue and the waiting poll of a device (it was unlinked). */
    forget(login: string, deviceId: string): void {
        const key = this.key(login, deviceId);
        this.queues.delete(key);
        const waiter = this.waiters.get(key);
        if (waiter) {
            this.finish(key, waiter, true);
        }
    }

    protected finish(key: string, waiter: Waiter, empty = false): void {
        if (this.waiters.get(key) !== waiter) {
            return;
        }
        this.waiters.delete(key);
        this.clearTimer(waiter.timer);
        waiter.resolve(empty ? [] : this.drain(key));
    }

    protected drain(key: string): QaapHandoffDeviceRequest[] {
        const ready = this.fresh(this.queues.get(key));
        this.queues.delete(key);
        return ready;
    }

    protected fresh(requests: readonly QaapHandoffDeviceRequest[] | undefined): QaapHandoffDeviceRequest[] {
        const now = this.now();
        return (requests ?? []).filter(request => now - request.requestedAt < QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS);
    }
}
