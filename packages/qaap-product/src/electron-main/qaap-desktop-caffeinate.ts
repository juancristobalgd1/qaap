// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { execFile } from 'child_process';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { QaapDesktopPowerStatus } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';
import { isCaffeinateReleasedForLowBattery, parsePmsetBattery, shouldHoldCaffeinate, type QaapBatteryReading } from './qaap-desktop-power-policy';
import { QaapDesktopSettingsStore } from './qaap-desktop-settings-store';

/** The slice of Electron and the OS this class uses, injectable so specs run without Electron. */
export const QaapDesktopCaffeinateSource = Symbol('QaapDesktopCaffeinateSource');
export interface QaapDesktopCaffeinateSource {
    startBlocker(): number;
    stopBlocker(id: number): void;
    /** `undefined`: no reliable reading on this platform. */
    readBattery(): Promise<QaapBatteryReading | undefined>;
    /** Calls `listener` when the computer switches between battery and AC. Returns the function that removes it. */
    onPowerSourceChange(listener: () => void): () => void;
}

/**
 * Electron is loaded on first use, so this file (and its spec) never needs the Electron runtime.
 *
 * Electron has no battery level API (Electron 42 only exposes `powerMonitor.isOnBatteryPower()`), so on macOS the level
 * comes from `pmset -g batt`; elsewhere only on-battery / on-AC is known and the level stays unknown.
 */
export function createElectronQaapDesktopCaffeinateSource(): QaapDesktopCaffeinateSource {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = (): typeof import('electron') => require('electron');
    return {
        startBlocker: () => electron().powerSaveBlocker.start('prevent-app-suspension'),
        stopBlocker: id => electron().powerSaveBlocker.stop(id),
        readBattery: () => new Promise(resolve => {
            if (process.platform !== 'darwin') {
                resolve({ onBattery: electron().powerMonitor.isOnBatteryPower() });
                return;
            }
            execFile('pmset', ['-g', 'batt'], { timeout: 5000 }, (error, stdout) => {
                resolve(error ? { onBattery: electron().powerMonitor.isOnBatteryPower() } : parsePmsetBattery(stdout));
            });
        }),
        onPowerSourceChange: listener => {
            const monitor = electron().powerMonitor as unknown as {
                on(name: string, handler: () => void): void;
                removeListener(name: string, handler: () => void): void;
            };
            monitor.on('on-battery', listener);
            monitor.on('on-ac', listener);
            return () => {
                monitor.removeListener('on-battery', listener);
                monitor.removeListener('on-ac', listener);
            };
        },
    };
}

/** How often the battery level is looked at while the wake lock is wanted. */
export const QAAP_CAFFEINATE_BATTERY_POLL_MS = 60_000;

/**
 * "Caffeinate while agents are running" (Settings → General, desktop). While the option is on and the backend reports
 * at least one local agent turn, holds a `prevent-app-suspension` power save blocker, and lets it go when the turns
 * end, the option is turned off, or the computer runs on battery below 10 %.
 *
 * Independent of the handoff wake lock: this class owns ITS OWN blocker id (`QaapCloudHandoffPowerMonitor` holds
 * another one while a transfer runs), so releasing one never releases the other. Note that `prevent-app-suspension`
 * stops idle sleep only: closing the lid on macOS still suspends the Mac, and the `suspend` power event still reaches
 * the automatic cloud handoff (`doc/qaap-auto-cloud-handoff.md`), which is what moves a running turn to the cloud.
 */
@injectable()
export class QaapDesktopCaffeinate implements ElectronMainApplicationContribution {

    @inject(QaapCloudHandoffMainBridge)
    protected readonly bridge: QaapCloudHandoffMainBridge;

    @inject(QaapDesktopSettingsStore)
    protected readonly settings: QaapDesktopSettingsStore;

    @inject(QaapDesktopCaffeinateSource) @optional()
    protected readonly injectedSource: QaapDesktopCaffeinateSource | undefined;

    protected source: QaapDesktopCaffeinateSource | undefined;
    protected blockerId: number | undefined;
    protected pollTimer: NodeJS.Timeout | undefined;
    /** Removes the powerMonitor listeners registered while polling; they live exactly as long as the poll timer. */
    protected unsubscribePowerSource: (() => void) | undefined;
    protected evaluations = 0;
    /** Last battery reading of {@link evaluate} (reported by {@link getPowerStatus}). */
    protected lastBattery: QaapBatteryReading | undefined;
    protected releasedForLowBattery = false;
    protected started = false;

    onStart(): void {
        this.start();
    }

    onStop(): void {
        this.stopPolling();
        this.release();
    }

    /** Subscribes to the turns count and the setting. Idempotent. */
    start(): void {
        if (this.started) {
            return;
        }
        this.started = true;
        this.bridge.onDidChangeAgentTurns(() => { void this.evaluate(); });
        this.settings.onDidChange(() => { void this.evaluate(); });
        void this.evaluate();
    }

    /** Re-decides whether the blocker is wanted. The newest call wins when battery reads overlap. */
    async evaluate(): Promise<void> {
        const evaluation = ++this.evaluations;
        const enabled = this.settings.get().caffeinateWhileAgentsRunning;
        const runningTurns = this.bridge.getAgentTurns();
        if (!enabled || runningTurns <= 0) {
            this.stopPolling();
            this.release();
            this.lastBattery = undefined;
            this.releasedForLowBattery = false;
            return;
        }
        const source = this.getSource();
        if (!this.pollTimer) {
            this.unsubscribePowerSource = source.onPowerSourceChange(() => { void this.evaluate(); });
            this.pollTimer = setInterval(() => { void this.evaluate(); }, QAAP_CAFFEINATE_BATTERY_POLL_MS);
            this.pollTimer.unref();
        }
        let battery: QaapBatteryReading | undefined;
        try {
            battery = await source.readBattery();
        } catch {
            battery = undefined;
        }
        if (evaluation !== this.evaluations) {
            return;
        }
        this.lastBattery = battery;
        this.releasedForLowBattery = isCaffeinateReleasedForLowBattery({ enabled, runningTurns, battery });
        if (shouldHoldCaffeinate({ enabled, runningTurns, battery })) {
            this.hold(source);
        } else {
            this.release();
        }
    }

    /** For the sidebar notice "Caffeinate paused: battery below 10%". */
    getPowerStatus(): QaapDesktopPowerStatus {
        const percent = this.lastBattery?.onBattery ? this.lastBattery.percent : undefined;
        return {
            caffeinateEnabled: this.settings.get().caffeinateWhileAgentsRunning,
            agentTurns: this.bridge.getAgentTurns(),
            ...(percent !== undefined ? { batteryPercent: percent } : {}),
            releasedForLowBattery: this.releasedForLowBattery
        };
    }

    protected getSource(): QaapDesktopCaffeinateSource {
        this.source ??= this.injectedSource ?? createElectronQaapDesktopCaffeinateSource();
        return this.source;
    }

    protected hold(source: QaapDesktopCaffeinateSource): void {
        if (this.blockerId === undefined) {
            this.blockerId = source.startBlocker();
            console.info('[qaap-power] caffeinate: keeping the system awake while agents run');
        }
    }

    protected release(): void {
        if (this.blockerId !== undefined && this.source) {
            this.source.stopBlocker(this.blockerId);
            console.info('[qaap-power] caffeinate: released the wake lock');
        }
        this.blockerId = undefined;
    }

    protected stopPolling(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
        this.unsubscribePowerSource?.();
        this.unsubscribePowerSource = undefined;
    }
}
