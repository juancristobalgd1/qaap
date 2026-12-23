// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type {
    QaapDesktopPowerStatus,
    QaapDesktopSettings,
    QaapDesktopSettingsService,
    QaapDesktopSettingsSnapshot,
    QaapDesktopUpdateStatus,
} from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import { QaapDesktopBackground } from './qaap-desktop-background';
import { QaapDesktopCaffeinate } from './qaap-desktop-caffeinate';
import { QaapDesktopSettingsStore } from './qaap-desktop-settings-store';
import { QaapDesktopUpdater } from './qaap-desktop-updater';

/** Electron main side of the desktop options of Settings → General (RPC to the renderer). */
@injectable()
export class QaapDesktopSettingsMainService implements QaapDesktopSettingsService {

    @inject(QaapDesktopSettingsStore)
    protected readonly store: QaapDesktopSettingsStore;

    @inject(QaapDesktopUpdater)
    protected readonly updater: QaapDesktopUpdater;

    @inject(QaapDesktopCaffeinate)
    protected readonly caffeinate: QaapDesktopCaffeinate;

    @inject(QaapDesktopBackground)
    protected readonly background: QaapDesktopBackground;

    async get(): Promise<QaapDesktopSettingsSnapshot> {
        return this.snapshot(this.store.get());
    }

    async set(patch: Partial<QaapDesktopSettings>): Promise<QaapDesktopSettingsSnapshot> {
        // Only the known booleans are taken from the renderer.
        const clean: { -readonly [K in keyof QaapDesktopSettings]?: QaapDesktopSettings[K] } = {};
        if (typeof patch?.caffeinateWhileAgentsRunning === 'boolean') {
            clean.caffeinateWhileAgentsRunning = patch.caffeinateWhileAgentsRunning;
        }
        if (typeof patch?.restartAutomaticallyOnUpdate === 'boolean') {
            clean.restartAutomaticallyOnUpdate = patch.restartAutomaticallyOnUpdate;
        }
        if (typeof patch?.keepRunningInBackground === 'boolean') {
            clean.keepRunningInBackground = patch.keepRunningInBackground;
        }
        return this.snapshot(this.store.set(clean));
    }

    async setOpenAtLogin(open: boolean): Promise<QaapDesktopSettingsSnapshot> {
        this.background.setOpenAtLogin(open === true);
        return this.get();
    }

    async getUpdateStatus(): Promise<QaapDesktopUpdateStatus> {
        return this.updater.getUpdateStatus();
    }

    async installUpdateNow(): Promise<void> {
        this.updater.installDownloadedUpdateNow();
    }

    async getPowerStatus(): Promise<QaapDesktopPowerStatus> {
        return this.caffeinate.getPowerStatus();
    }

    protected snapshot(settings: QaapDesktopSettings): QaapDesktopSettingsSnapshot {
        const openAtLogin = this.background.getOpenAtLogin();
        return {
            ...settings,
            canInstallUpdatesInPlace: this.updater.canInstallUpdatesInPlace(),
            canRunInBackground: this.background.isSupported(),
            ...(openAtLogin !== undefined ? { openAtLogin } : {}),
        };
    }
}
