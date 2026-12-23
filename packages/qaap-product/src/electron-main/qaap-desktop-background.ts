// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import type { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import * as path from 'path';
import { QaapDesktopSettingsStore } from './qaap-desktop-settings-store';

/** One entry of the menu bar icon's menu. */
export interface QaapDesktopTrayItem {
    readonly label: string;
    readonly click: () => void;
}

/** The Electron pieces {@link QaapDesktopBackground} uses (faked in its spec). */
export const QaapDesktopBackgroundHost = Symbol('QaapDesktopBackgroundHost');
export interface QaapDesktopBackgroundHost {
    readonly platform: NodeJS.Platform;
    /** Login items only make sense for the installed app: in development they would register the bare Electron binary. */
    readonly packaged: boolean;
    /** Shows the menu bar icon; returns the function that removes it. */
    showTray(tooltip: string, items: readonly QaapDesktopTrayItem[]): () => void;
    onActivate(listener: () => void): void;
    onBeforeQuit(listener: () => void): void;
    onWindowCreated(listener: () => void): void;
    isOpenAtLogin(): boolean;
    setOpenAtLogin(open: boolean): void;
    wasOpenedAtLogin(): boolean;
    quit(): void;
}

const QAAP_TRAY_ICON = path.join('resources', 'media', 'qaap-trayTemplate.png');

/** Electron is loaded on first use, so this file (and its spec) never needs the Electron runtime. */
export function createElectronQaapDesktopBackgroundHost(): QaapDesktopBackgroundHost {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = (): typeof import('electron') => require('electron');
    return {
        platform: process.platform,
        get packaged(): boolean { return electron().app.isPackaged; },
        showTray: (tooltip, items) => {
            const { app, Menu, nativeImage, Tray } = electron();
            const icon = findQaapPackageFile('@theia/qaap-product', QAAP_TRAY_ICON, { startDirectory: app.getAppPath() });
            const tray = new Tray(icon ?? nativeImage.createEmpty());
            if (!icon) {
                tray.setTitle('Qaap');
            }
            tray.setToolTip(tooltip);
            tray.setContextMenu(Menu.buildFromTemplate(items.map(item => ({ label: item.label, click: item.click }))));
            return () => tray.destroy();
        },
        onActivate: listener => { electron().app.on('activate', listener); },
        onBeforeQuit: listener => { electron().app.on('before-quit', listener); },
        onWindowCreated: listener => { electron().app.on('browser-window-created', listener); },
        isOpenAtLogin: () => electron().app.getLoginItemSettings().openAtLogin,
        setOpenAtLogin: open => electron().app.setLoginItemSettings({ openAtLogin: open }),
        wasOpenedAtLogin: () => electron().app.getLoginItemSettings().wasOpenedAtLogin === true,
        quit: () => electron().app.quit(),
    };
}

/**
 * Keeps Qaap available on a Mac with its window closed. Agents, and the phone that sends tasks to this computer, are
 * served by the backend, which lives as long as the app does: closing the window used to end both. With "Keep running
 * when the window is closed" on (the default on macOS) the app stays in the menu bar; Quit (⌘Q, the Dock or the menu
 * bar) still ends it. "Open at login" starts it without a window.
 */
@injectable()
export class QaapDesktopBackground implements ElectronMainApplicationContribution {

    @inject(QaapDesktopSettingsStore)
    protected readonly settings: QaapDesktopSettingsStore;

    @inject(QaapDesktopBackgroundHost) @optional()
    protected readonly injectedHost: QaapDesktopBackgroundHost | undefined;

    protected electronHost: QaapDesktopBackgroundHost | undefined;
    protected hideTray: (() => void) | undefined;
    protected showWindow: (() => void) | undefined;
    /**
     * A quit was asked for. Theia cancels it to let the frontend save, closes the window and quits again once every
     * window is closed: that second step must not be mistaken for a person closing the window.
     */
    protected quitting = false;

    onStart(application: ElectronMainApplication): void {
        if (!this.isSupported()) {
            return;
        }
        this.showWindow = () => { void (application as ElectronMainApplication & { showMainWindow?(): Promise<void> }).showMainWindow?.(); };
        this.host.onActivate(() => this.showWindow?.());
        this.settings.onDidChange(() => this.syncTray());
        this.syncTray();
    }

    onStop(): void {
        this.hideTray?.();
        this.hideTray = undefined;
    }

    /** Called before the first window exists, so no quit is missed. */
    watchQuit(): void {
        if (this.isSupported()) {
            this.host.onBeforeQuit(() => { this.quitting = true; });
            // Work went on after all.
            this.host.onWindowCreated(() => this.quitCancelled());
        }
    }

    /** A window refused to close, so the quit is over: closing that window later is a plain close again. */
    quitCancelled(): void {
        this.quitting = false;
    }

    isSupported(): boolean {
        return this.host.platform === 'darwin';
    }

    /** Whether the app stays alive now that its last window is closed. */
    staysOpenWithoutWindows(): boolean {
        return this.isSupported() && !this.quitting && this.settings.get().keepRunningInBackground;
    }

    /** macOS started the app at login: no window until the person asks for one. */
    startsWithoutWindow(): boolean {
        return this.isSupported() && this.settings.get().keepRunningInBackground && this.host.wasOpenedAtLogin();
    }

    /** `undefined` where the option does not exist (other systems, development runs). */
    getOpenAtLogin(): boolean | undefined {
        return this.isSupported() && this.host.packaged ? this.host.isOpenAtLogin() : undefined;
    }

    setOpenAtLogin(open: boolean): void {
        if (this.getOpenAtLogin() !== undefined) {
            this.host.setOpenAtLogin(open);
        }
    }

    protected get host(): QaapDesktopBackgroundHost {
        return this.injectedHost ?? (this.electronHost ??= createElectronQaapDesktopBackgroundHost());
    }

    protected syncTray(): void {
        const wanted = this.settings.get().keepRunningInBackground;
        if (wanted && !this.hideTray) {
            this.hideTray = this.host.showTray('Qaap', [
                { label: nls.localize('qaap/desktop/tray/open', 'Open Qaap'), click: () => this.showWindow?.() },
                { label: nls.localize('qaap/desktop/tray/quit', 'Quit Qaap'), click: () => this.host.quit() },
            ]);
        } else if (!wanted && this.hideTray) {
            this.hideTray();
            this.hideTray = undefined;
        }
    }
}
