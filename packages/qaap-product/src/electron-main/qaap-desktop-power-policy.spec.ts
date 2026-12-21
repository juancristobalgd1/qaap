// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isCaffeinateReleasedForLowBattery, parsePmsetBattery, shouldHoldCaffeinate } from './qaap-desktop-power-policy';

describe('qaap-desktop-power-policy', () => {
    describe('shouldHoldCaffeinate', () => {
        it('holds only when enabled and a turn runs', () => {
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 1 })).to.equal(true);
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 3 })).to.equal(true);
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 0 })).to.equal(false);
            expect(shouldHoldCaffeinate({ enabled: false, runningTurns: 2 })).to.equal(false);
        });

        it('lets go below 10% on battery, but not at 10% or above', () => {
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 1, battery: { percent: 9, onBattery: true } })).to.equal(false);
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 1, battery: { percent: 10, onBattery: true } })).to.equal(true);
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 1, battery: { percent: 80, onBattery: true } })).to.equal(true);
        });

        it('keeps holding when plugged in at a low level or when the level is unknown', () => {
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 1, battery: { percent: 4, onBattery: false } })).to.equal(true);
            expect(shouldHoldCaffeinate({ enabled: true, runningTurns: 1, battery: { onBattery: true } })).to.equal(true);
        });
    });

    describe('isCaffeinateReleasedForLowBattery', () => {
        it('is true only while the option is on, a turn runs and the battery is below the minimum', () => {
            expect(isCaffeinateReleasedForLowBattery({ enabled: true, runningTurns: 1, battery: { percent: 9, onBattery: true } })).to.equal(true);
            expect(isCaffeinateReleasedForLowBattery({ enabled: true, runningTurns: 1, battery: { percent: 10, onBattery: true } })).to.equal(false);
            expect(isCaffeinateReleasedForLowBattery({ enabled: true, runningTurns: 1, battery: { percent: 5, onBattery: false } })).to.equal(false);
            expect(isCaffeinateReleasedForLowBattery({ enabled: true, runningTurns: 0, battery: { percent: 5, onBattery: true } })).to.equal(false);
            expect(isCaffeinateReleasedForLowBattery({ enabled: false, runningTurns: 1, battery: { percent: 5, onBattery: true } })).to.equal(false);
            expect(isCaffeinateReleasedForLowBattery({ enabled: true, runningTurns: 1 })).to.equal(false);
        });
    });

    describe('parsePmsetBattery', () => {
        it('reads a discharging laptop', () => {
            const out = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t57%; discharging; 3:12 remaining present: true\n";
            expect(parsePmsetBattery(out)).to.deep.equal({ percent: 57, onBattery: true });
        });

        it('reads a laptop on AC', () => {
            const out = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=4653155)\t8%; charging; 1:02 remaining present: true\n";
            expect(parsePmsetBattery(out)).to.deep.equal({ percent: 8, onBattery: false });
        });

        it('reads a desktop Mac without a battery', () => {
            expect(parsePmsetBattery("Now drawing from 'AC Power'\n")).to.deep.equal({ onBattery: false });
        });

        it('reads garbage as plugged in, level unknown', () => {
            expect(parsePmsetBattery('')).to.deep.equal({ onBattery: false });
        });
    });
});
