// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Latest-request token for a view that opens after an asynchronous load. `begin()` starts a request and returns its
 * ticket. When the load finishes, the request may open the view only if `isCurrent(ticket)` still holds: the user
 * closed the view, or started another request, or navigated elsewhere in the meantime. `cancel()` invalidates every
 * pending request without starting one.
 */
export class QaapDeferredViewGate {
    protected current = 0;

    begin(): number {
        this.current += 1;
        return this.current;
    }

    cancel(): void {
        this.current += 1;
    }

    isCurrent(ticket: number): boolean {
        return ticket === this.current;
    }
}
