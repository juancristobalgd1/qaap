// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** "Caffeinate while agents are running" lets go of the wake lock below this battery level. */
export const QAAP_CAFFEINATE_MIN_BATTERY_PERCENT = 10;

export interface QaapBatteryReading {
    /** Charge in percent; `undefined` when the platform gives no reliable number. */
    readonly percent?: number;
    /** True while the computer runs on its battery (not plugged in). */
    readonly onBattery: boolean;
}

export interface QaapCaffeinateInput {
    readonly enabled: boolean;
    /** Local agent turns running now (reported by the backend). */
    readonly runningTurns: number;
    readonly battery?: QaapBatteryReading;
}

/**
 * Whether the wake lock must be held: the option is on, at least one local turn runs, and the computer is not
 * discharging below {@link QAAP_CAFFEINATE_MIN_BATTERY_PERCENT}. Plugged in it is held at any level (nothing to
 * protect); an unknown level (no reliable reading) does not block it.
 */
export function shouldHoldCaffeinate(input: QaapCaffeinateInput): boolean {
    if (!input.enabled || input.runningTurns <= 0) {
        return false;
    }
    const battery = input.battery;
    if (battery?.onBattery && typeof battery.percent === 'number' && battery.percent < QAAP_CAFFEINATE_MIN_BATTERY_PERCENT) {
        return false;
    }
    return true;
}

/**
 * Parses `pmset -g batt` (macOS), e.g.
 * `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t57%; discharging; 3:12 remaining present: true`.
 * A desktop Mac has no internal battery: the answer is "plugged in, no level".
 */
export function parsePmsetBattery(output: string): QaapBatteryReading {
    const source = /Now drawing from '([^']*)'/.exec(output)?.[1];
    const percentMatch = /(\d{1,3})%/.exec(output);
    const percent = percentMatch ? Math.min(100, Number(percentMatch[1])) : undefined;
    return { ...(percent !== undefined ? { percent } : {}), onBattery: /battery/i.test(source ?? '') };
}

/**
 * The option is on and agents run, yet the wake lock is not held because the computer discharges below
 * {@link QAAP_CAFFEINATE_MIN_BATTERY_PERCENT}: what the "Caffeinate paused" notice reports.
 */
export function isCaffeinateReleasedForLowBattery(input: QaapCaffeinateInput): boolean {
    return input.enabled && input.runningTurns > 0 && !shouldHoldCaffeinate(input);
}
