// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_ANIMATION_GRID_MS } from '@theia/qaap-shared-core/lib/common/qaap-animation-grid-step';

export interface QaapThinkingOrbClock {
    now(): number;
    setTimeout(callback: () => void, ms: number): number;
    clearTimeout(handle: number): void;
    requestAnimationFrame(callback: () => void): number;
    cancelAnimationFrame(handle: number): void;
}

const windowClock: QaapThinkingOrbClock = {
    now: () => performance.now(),
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: handle => window.clearTimeout(handle),
    requestAnimationFrame: callback => window.requestAnimationFrame(callback),
    cancelAnimationFrame: handle => window.cancelAnimationFrame(handle),
};

/**
 * One frame loop for every visible orb, capped at about 33 frames a second. Sharing it keeps all orbs
 * in the same display frame; a `requestAnimationFrame` loop per orb ran at the screen's full rate.
 * The loop stops when nothing is subscribed.
 */
export class QaapThinkingOrbTicker {

    protected readonly draws = new Set<() => void>();
    protected timer: number | undefined;
    protected frame: number | undefined;

    constructor(protected readonly clock: QaapThinkingOrbClock = windowClock) { }

    /** Draws on every tick until the returned function is called. */
    add(draw: () => void): () => void {
        this.draws.add(draw);
        this.schedule();
        return () => {
            this.draws.delete(draw);
            if (this.draws.size === 0) {
                this.stop();
            }
        };
    }

    protected schedule(): void {
        if (this.timer !== undefined || this.frame !== undefined || this.draws.size === 0) {
            return;
        }
        // To the next instant of the grid the other decorations step on, so they share the frame.
        const wait = QAAP_ANIMATION_GRID_MS - (this.clock.now() % QAAP_ANIMATION_GRID_MS);
        this.timer = this.clock.setTimeout(() => {
            this.timer = undefined;
            this.frame = this.clock.requestAnimationFrame(() => {
                this.frame = undefined;
                this.draws.forEach(draw => draw());
                this.schedule();
            });
        }, wait < QAAP_ANIMATION_GRID_MS / 4 ? wait + QAAP_ANIMATION_GRID_MS : wait);
    }

    protected stop(): void {
        if (this.timer !== undefined) {
            this.clock.clearTimeout(this.timer);
            this.timer = undefined;
        }
        if (this.frame !== undefined) {
            this.clock.cancelAnimationFrame(this.frame);
            this.frame = undefined;
        }
    }
}
