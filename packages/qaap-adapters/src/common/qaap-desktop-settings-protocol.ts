// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Desktop-only options of Settings → General, owned by the Electron main process (it has to honour them before any
 * window exists, and the web build has neither): the renderer reads and writes them over this RPC service.
 */
export const QAAP_DESKTOP_SETTINGS_SERVICE_PATH = '/services/qaap-desktop-settings';
export const QaapDesktopSettingsService = Symbol('QaapDesktopSettingsService');

export interface QaapDesktopSettings {
    /** Keep the Mac awake (`prevent-app-suspension`) while a local agent turn runs. Default off. */
    readonly caffeinateWhileAgentsRunning: boolean;
    /** Install a downloaded update and restart as soon as no agent turn runs. Default on. */
    readonly restartAutomaticallyOnUpdate: boolean;
    /** macOS: closing the last window leaves the app in the menu bar, so agents and the phone keep working. Default on. */
    readonly keepRunningInBackground: boolean;
}

export const QAAP_DESKTOP_SETTINGS_DEFAULTS: QaapDesktopSettings = {
    caffeinateWhileAgentsRunning: false,
    restartAutomaticallyOnUpdate: true,
    keepRunningInBackground: true,
};

export interface QaapDesktopSettingsSnapshot extends QaapDesktopSettings {
    /** This build installs updates in place (Windows, signed macOS, Linux AppImage). Otherwise "restart on update" has no effect. */
    readonly canInstallUpdatesInPlace: boolean;
    /** The app can stay open without a window here (macOS). */
    readonly canRunInBackground?: boolean;
    /** The system opens the app at login, as the system reports it; absent where the option does not exist. */
    readonly openAtLogin?: boolean;
}

/** State of the desktop auto-updater, for the sidebar notice "Update ready to install". */
export interface QaapDesktopUpdateStatus {
    /** An update was downloaded and waits to be installed (auto-install builds only). */
    readonly downloaded: boolean;
    readonly version?: string;
    /** "Restart automatically on update" is on and a local agent turn still runs: it installs when the turns end. */
    readonly waitingForAgents: boolean;
    /** This build installs updates in place; without it "Restart now" has nothing to install. */
    readonly canAutoInstall: boolean;
}

/** State of "Caffeinate while agents are running", for the sidebar notice "Caffeinate paused". */
export interface QaapDesktopPowerStatus {
    readonly caffeinateEnabled: boolean;
    /** Local agent turns running now. */
    readonly agentTurns: number;
    /** Last battery reading in percent (`undefined` when unknown or never read). */
    readonly batteryPercent?: number;
    /** The option is on and turns run, but the wake lock was let go because the battery is below the minimum. */
    readonly releasedForLowBattery: boolean;
}

export interface QaapDesktopSettingsService {
    get(): Promise<QaapDesktopSettingsSnapshot>;
    set(patch: Partial<QaapDesktopSettings>): Promise<QaapDesktopSettingsSnapshot>;
    /** Adds the app to, or removes it from, the system's login items. The answer carries what the system then reports. */
    setOpenAtLogin(open: boolean): Promise<QaapDesktopSettingsSnapshot>;
    getUpdateStatus(): Promise<QaapDesktopUpdateStatus>;
    /** Quits and installs the downloaded update ("Restart now"); a no-op while none is downloaded. */
    installUpdateNow(): Promise<void>;
    getPowerStatus(): Promise<QaapDesktopPowerStatus>;
}
