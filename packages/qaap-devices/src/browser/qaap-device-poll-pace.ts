/********************************************************************************
 * Copyright (C) 2026 and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 *
 * SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
 ********************************************************************************/

/** Quiet polls at full speed before slowing down. */
export const QAAP_DEVICE_QUIET_POLLS_BEFORE_BACKOFF = 5;
/** Longest gap, in ticks of the session poll: an agent's device still shows within this many. */
export const QAAP_DEVICE_MAX_POLL_TICKS = 5;

/**
 * Slows the device session poll while there is nothing to see: no session, nothing booting and no panel on screen.
 * The timer keeps ticking; only every nth tick polls, with n growing 2, 4, 5.
 */
export class QaapDevicePollPace {

    protected quietPolls = 0;
    protected ticks = 0;

    /** Back to polling on every tick: the user asked for the panel, came back, or a device showed up. */
    reset(): void {
        this.quietPolls = 0;
        this.ticks = 0;
    }

    record(active: boolean): void {
        if (active) {
            this.reset();
        } else {
            this.quietPolls++;
        }
    }

    /** Whether this tick should poll. */
    tick(): boolean {
        const slow = Math.max(0, this.quietPolls - QAAP_DEVICE_QUIET_POLLS_BEFORE_BACKOFF);
        const gap = Math.min(QAAP_DEVICE_MAX_POLL_TICKS, 2 ** Math.min(slow, 3));
        if (++this.ticks < gap) {
            return false;
        }
        this.ticks = 0;
        return true;
    }
}
