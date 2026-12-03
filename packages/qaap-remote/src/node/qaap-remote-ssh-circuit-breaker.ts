// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Failures within {@link QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS} that open the circuit of a server. */
export const QAAP_REMOTE_SSH_CIRCUIT_MAX_FAILURES = 5;
export const QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS = 60 * 60 * 1000;

const MAX_TRACKED_KEYS = 2_000;

/**
 * A circuit per server: after 5 failed connection attempts within an hour Qaaq stops dialling it until the oldest of
 * those failures is an hour old. It is what keeps a wrong key, a dead server or a hostile loop from turning the shared
 * egress IP into a source of brute-force noise. A success closes the circuit.
 */
export class QaapRemoteSshCircuitBreaker {

    protected readonly failures = new Map<string, number[]>();

    constructor(protected readonly now: () => number = Date.now) { }

    /** Seconds until the server may be dialled again, or `undefined` while the circuit is closed. */
    retryAfterSeconds(key: string): number | undefined {
        const recent = this.recent(key);
        if (recent.length < QAAP_REMOTE_SSH_CIRCUIT_MAX_FAILURES) {
            return undefined;
        }
        // It closes when the failure that put the count at the limit leaves the window.
        const releasedAt = recent[recent.length - QAAP_REMOTE_SSH_CIRCUIT_MAX_FAILURES] + QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS;
        return Math.max(1, Math.ceil((releasedAt - this.now()) / 1000));
    }

    recordFailure(key: string): void {
        const recent = this.recent(key);
        recent.push(this.now());
        this.failures.set(key, recent);
        if (this.failures.size > MAX_TRACKED_KEYS) {
            for (const known of [...this.failures.keys()]) {
                if (this.recent(known).length === 0) {
                    this.failures.delete(known);
                }
            }
        }
    }

    recordSuccess(key: string): void {
        this.failures.delete(key);
    }

    /** Forgets a server (it was deleted, or its key or fingerprint was replaced on purpose). */
    reset(key: string): void {
        this.failures.delete(key);
    }

    protected recent(key: string): number[] {
        const since = this.now() - QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS;
        const recent = (this.failures.get(key) ?? []).filter(at => at > since);
        if (recent.length === 0) {
            this.failures.delete(key);
        } else {
            this.failures.set(key, recent);
        }
        return recent;
    }
}
