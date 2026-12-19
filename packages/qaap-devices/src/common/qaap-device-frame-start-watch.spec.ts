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

import { expect } from 'chai';
import { QaapDeviceFrameStartScheduler, QaapDeviceFrameStartWatch } from './qaap-device-frame-start-watch';

/** Scheduler that only fires timers when the test advances it. */
function manualScheduler(): QaapDeviceFrameStartScheduler & { advance(ms: number): void; pending(): number } {
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { due: number; callback: () => void }>();
    return {
        setTimeout: (callback: () => void, ms: number): unknown => {
            const id = nextId++;
            timers.set(id, { due: now + ms, callback });
            return id;
        },
        clearTimeout: (handle: unknown): void => {
            timers.delete(handle as number);
        },
        advance: (ms: number): void => {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.due <= now && timers.delete(id)) {
                    timer.callback();
                }
            }
        },
        pending: (): number => timers.size
    };
}

describe('QaapDeviceFrameStartWatch', () => {

    it('fires once when the timeout elapses before the watch is cancelled', () => {
        const scheduler = manualScheduler();
        const watch = new QaapDeviceFrameStartWatch(scheduler);
        let fired = 0;
        watch.start(15_000, () => fired++);
        expect(watch.armed).to.equal(true);
        scheduler.advance(14_999);
        expect(fired).to.equal(0);
        scheduler.advance(1);
        expect(fired).to.equal(1);
        expect(watch.armed).to.equal(false);
        scheduler.advance(60_000);
        expect(fired).to.equal(1);
    });

    it('does not fire after a first frame cancels the watch', () => {
        const scheduler = manualScheduler();
        const watch = new QaapDeviceFrameStartWatch(scheduler);
        let fired = 0;
        watch.start(15_000, () => fired++);
        scheduler.advance(5_000);
        watch.cancel();
        expect(watch.armed).to.equal(false);
        expect(scheduler.pending()).to.equal(0);
        scheduler.advance(60_000);
        expect(fired).to.equal(0);
    });

    it('re-arming replaces the previous timer so only the latest timeout fires', () => {
        const scheduler = manualScheduler();
        const watch = new QaapDeviceFrameStartWatch(scheduler);
        const fired: string[] = [];
        watch.start(1_000, () => fired.push('first'));
        scheduler.advance(500);
        watch.start(1_000, () => fired.push('second'));
        expect(scheduler.pending()).to.equal(1);
        scheduler.advance(600);
        expect(fired).to.deep.equal([]);
        scheduler.advance(400);
        expect(fired).to.deep.equal(['second']);
    });

    it('cancel is a no-op when nothing is armed', () => {
        const watch = new QaapDeviceFrameStartWatch(manualScheduler());
        expect(() => watch.cancel()).to.not.throw();
        expect(watch.armed).to.equal(false);
    });
});
