// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapThinkingOrbClock, QaapThinkingOrbTicker } from './qaap-thinking-orb-ticker';

/** A 120 Hz display: timers and frames run on a virtual clock, and every requested frame is counted. */
class FakeDisplay implements QaapThinkingOrbClock {
    time = 0;
    frames = 0;
    private next = 1;
    private readonly queue = new Map<number, { at: number; run: () => void }>();

    now(): number {
        return this.time;
    }

    setTimeout(run: () => void, ms: number): number {
        this.queue.set(this.next, { at: this.time + ms, run });
        return this.next++;
    }

    clearTimeout(handle: number): void {
        this.queue.delete(handle);
    }

    requestAnimationFrame(run: () => void): number {
        const vsync = 1000 / 120;
        this.frames++;
        this.queue.set(this.next, { at: (Math.floor(this.time / vsync) + 1) * vsync, run });
        return this.next++;
    }

    cancelAnimationFrame(handle: number): void {
        this.queue.delete(handle);
    }

    get pending(): number {
        return this.queue.size;
    }

    advance(ms: number): void {
        const end = this.time + ms;
        for (; ;) {
            const due = [...this.queue].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) {
                break;
            }
            this.queue.delete(due[0]);
            this.time = due[1].at;
            due[1].run();
        }
        this.time = end;
    }
}

describe('QaapThinkingOrbTicker', () => {
    it('draws every orb about 33 times a second on one shared frame, not once per display frame', () => {
        const display = new FakeDisplay();
        const ticker = new QaapThinkingOrbTicker(display);
        let first = 0;
        let second = 0;
        ticker.add(() => first++);
        ticker.add(() => second++);
        display.advance(1000);
        expect(first).to.be.within(30, 34);
        expect(second).to.equal(first);
        expect(display.frames).to.be.within(first, first + 1);
    });

    it('asks for nothing once the last orb leaves, and resumes when one returns', () => {
        const display = new FakeDisplay();
        const ticker = new QaapThinkingOrbTicker(display);
        let draws = 0;
        const remove = ticker.add(() => draws++);
        display.advance(200);
        remove();
        const drawn = draws;
        const frames = display.frames;
        display.advance(1000);
        expect(draws).to.equal(drawn);
        expect(display.frames).to.equal(frames);
        expect(display.pending).to.equal(0);
        ticker.add(() => draws++);
        display.advance(200);
        expect(draws).to.be.greaterThan(drawn);
    });
});
