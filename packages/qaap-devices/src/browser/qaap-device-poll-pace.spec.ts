/********************************************************************************
 * Copyright (C) 2026 and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 *
 * SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
 ********************************************************************************/

import { expect } from 'chai';
import { QAAP_DEVICE_MAX_POLL_TICKS, QaapDevicePollPace } from './qaap-device-poll-pace';

describe('QaapDevicePollPace', () => {
    /** Ticks (2 s each) on which a poll is sent, when each poll answers `active(tick)`. */
    function run(pace: QaapDevicePollPace, ticks: number, active: (tick: number) => boolean = () => false): number[] {
        const polled: number[] = [];
        for (let tick = 1; tick <= ticks; tick++) {
            if (pace.tick()) {
                polled.push(tick);
                pace.record(active(tick));
            }
        }
        return polled;
    }

    it('keeps polling every tick while there is a device or the panel is open', () => {
        expect(run(new QaapDevicePollPace(), 30, () => true)).to.have.length(30);
    });

    it('slows down when idle, never beyond the longest gap', () => {
        const polled = run(new QaapDevicePollPace(), 150);
        // Five minutes: 150 polls before.
        expect(polled.length).to.be.lessThan(40);
        const gaps = polled.slice(1).map((tick, i) => tick - polled[i]);
        expect(Math.max(...gaps)).to.equal(QAAP_DEVICE_MAX_POLL_TICKS);
    });

    it('returns to every tick on reset and as soon as a device appears', () => {
        const pace = new QaapDevicePollPace();
        run(pace, 100);
        pace.reset();
        expect(pace.tick()).to.equal(true);
        run(pace, 100);
        const polled = run(pace, 30, () => true);
        expect(polled[0]).to.be.at.most(QAAP_DEVICE_MAX_POLL_TICKS);
        expect(polled).to.have.length(30 - polled[0] + 1);
    });
});
