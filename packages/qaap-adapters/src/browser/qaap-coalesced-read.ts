// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** A read running this long is taken for hung: later callers stop waiting for it. */
export const QAAP_COALESCED_READ_STALE_MS = 10_000;

interface Slot<T> {
    running?: { readonly promise: Promise<T>; readonly startedAt: number };
    /** Asked for but not sent yet: callers can still join it. */
    queued?: Promise<T>;
}

/**
 * Coalesces identical reads without ever answering with older data than a request of one's own would.
 * A caller only shares a request that has not been sent yet. While one is in flight, every later caller
 * shares a single follow-up, sent when it ends. So at most one request per key runs and one waits.
 */
export class QaapCoalescedRead<T> {

    protected readonly slots = new Map<string, Slot<T>>();

    read(key: string, load: () => Promise<T>): Promise<T> {
        const slot = this.slots.get(key) ?? {};
        this.slots.set(key, slot);
        if (slot.queued) {
            return slot.queued;
        }
        const queued: Promise<T> = this.turn(slot).then(() => {
            slot.queued = undefined;
            slot.running = { promise: queued, startedAt: Date.now() };
            return load();
        });
        slot.queued = queued;
        const settle = (): void => {
            if (slot.running?.promise === queued) {
                slot.running = undefined;
            }
            if (!slot.running && !slot.queued && this.slots.get(key) === slot) {
                this.slots.delete(key);
            }
        };
        queued.then(settle, settle);
        return queued;
    }

    /** Resolves when the next request may be sent: at once (after the current task), or when the running one ends. */
    protected turn(slot: Slot<T>): Promise<void> {
        const running = slot.running;
        const patience = running ? running.startedAt + QAAP_COALESCED_READ_STALE_MS - Date.now() : 0;
        if (!running || patience <= 0) {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const timer = setTimeout(resolve, patience);
            const done = (): void => {
                clearTimeout(timer);
                resolve();
            };
            running.promise.then(done, done);
        });
    }
}
