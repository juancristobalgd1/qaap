// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Timer functions used by {@link QaapDeviceFrameStartWatch}; injectable so the watch can be tested without a DOM. */
export interface QaapDeviceFrameStartScheduler {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

/**
 * Detects a live view that does not start in time. The panel arms it when it binds a stream and cancels it on the
 * first frame; when the timeout fires first, the panel shows an error with a retry action instead of a spinner.
 */
export class QaapDeviceFrameStartWatch {

    protected handle: unknown;

    constructor(protected readonly scheduler: QaapDeviceFrameStartScheduler = {
        setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
        clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
    }) { }

    /** Arms the watch. Re-arming replaces the previous timer. */
    start(timeoutMs: number, onTimeout: () => void): void {
        this.cancel();
        this.handle = this.scheduler.setTimeout(() => {
            this.handle = undefined;
            onTimeout();
        }, timeoutMs);
    }

    /** Disarms the watch; a pending timeout will not fire. */
    cancel(): void {
        if (this.handle !== undefined) {
            this.scheduler.clearTimeout(this.handle);
            this.handle = undefined;
        }
    }

    get armed(): boolean {
        return this.handle !== undefined;
    }
}
