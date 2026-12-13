// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { performance } from 'perf_hooks';

/**
 * Process-wide record of when this backend took the writer lock (`QAAP_WRITER_LOCK_FILE`), in `performance.now()`
 * milliseconds. `QaapWriterLockCliManager` marks it once the lock is held; `QaapBackendLifecycle` reads it to report
 * how long the handoff window took. It stays undefined when the lock is inert (desktop, dev and tenant backends).
 */
export class QaapWriterLockTiming {

    protected static acquiredAtMs: number | undefined;

    /** Called once the writer lock is held. */
    static markAcquired(): void {
        QaapWriterLockTiming.acquiredAtMs = performance.now();
    }

    /** `performance.now()` at acquisition, or undefined when this process never took the lock. */
    static get acquiredAt(): number | undefined {
        return QaapWriterLockTiming.acquiredAtMs;
    }

    /** Forgets the mark; for specs. */
    static clear(): void {
        QaapWriterLockTiming.acquiredAtMs = undefined;
    }
}
