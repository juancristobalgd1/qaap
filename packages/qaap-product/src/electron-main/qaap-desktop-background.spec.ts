// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
import { expect } from 'chai';
import type { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { QaapDesktopBackground, type QaapDesktopBackgroundHost, type QaapDesktopTrayItem } from './qaap-desktop-background';
import { QaapDesktopSettingsStore } from './qaap-desktop-settings-store';

describe('QaapDesktopBackground', () => {

    interface Harness {
        readonly background: QaapDesktopBackground;
        readonly settings: QaapDesktopSettingsStore;
        readonly fire: { activate(): void; beforeQuit(): void; windowCreated(): void };
        tray: readonly QaapDesktopTrayItem[] | undefined;
        opened: number;
        quits: number;
        openAtLogin: boolean;
    }

    function create(options: { platform?: NodeJS.Platform; packaged?: boolean; atLogin?: boolean } = {}): Harness {
        const listeners: Record<string, () => void> = {};
        const settings = new QaapDesktopSettingsStore();
        Object.assign(settings, { file: { filePath: '/nonexistent/qaap-settings.json' }, write: () => undefined });
        const background = new QaapDesktopBackground();
        const harness: Harness = {
            background, settings, tray: undefined, opened: 0, quits: 0, openAtLogin: false,
            fire: { activate: () => listeners.activate?.(), beforeQuit: () => listeners.beforeQuit?.(), windowCreated: () => listeners.windowCreated?.() },
        };
        const host: QaapDesktopBackgroundHost = {
            platform: options.platform ?? 'darwin', packaged: options.packaged ?? true,
            showTray: (_tooltip, items) => { harness.tray = items; return () => { harness.tray = undefined; }; },
            onActivate: listener => { listeners.activate = listener; },
            onBeforeQuit: listener => { listeners.beforeQuit = listener; },
            onWindowCreated: listener => { listeners.windowCreated = listener; },
            isOpenAtLogin: () => harness.openAtLogin,
            setOpenAtLogin: open => { harness.openAtLogin = open; },
            wasOpenedAtLogin: () => options.atLogin === true,
            quit: () => { harness.quits++; },
        };
        Object.assign(background, { settings, injectedHost: host });
        background.watchQuit();
        background.onStart({ showMainWindow: async () => { harness.opened++; } } as unknown as ElectronMainApplication);
        return harness;
    }

    it('stays open with its last window closed, and opens one again from the Dock or the menu bar', () => {
        const harness = create();
        expect(harness.background.staysOpenWithoutWindows()).to.equal(true);
        harness.fire.activate();
        harness.tray![0].click();
        expect(harness.opened).to.equal(2);
        harness.tray![1].click();
        expect(harness.quits).to.equal(1);
    });

    it('still quits: Theia closes the windows first and quits when the last one is gone', () => {
        const harness = create();
        harness.fire.beforeQuit();
        expect(harness.background.staysOpenWithoutWindows()).to.equal(false);
        harness.fire.windowCreated();
        expect(harness.background.staysOpenWithoutWindows()).to.equal(true);
    });

    it('goes back to staying open when a window refuses to close during a quit', () => {
        const harness = create();
        harness.fire.beforeQuit();
        harness.background.quitCancelled();
        expect(harness.background.staysOpenWithoutWindows()).to.equal(true);
    });

    it('follows the switch at once', () => {
        const harness = create();
        harness.settings.set({ keepRunningInBackground: false });
        expect([harness.tray, harness.background.staysOpenWithoutWindows()]).to.deep.equal([undefined, false]);
        harness.settings.set({ keepRunningInBackground: true });
        expect(harness.tray).to.have.length(2);
    });

    it('starts without a window only when macOS opened it at login and it may stay in the background', () => {
        expect(create().background.startsWithoutWindow()).to.equal(false);
        const atLogin = create({ atLogin: true });
        expect(atLogin.background.startsWithoutWindow()).to.equal(true);
        atLogin.settings.set({ keepRunningInBackground: false });
        expect(atLogin.background.startsWithoutWindow()).to.equal(false);
    });

    it('reports the login item as macOS does, and offers none in development', () => {
        const harness = create();
        harness.background.setOpenAtLogin(true);
        expect(harness.background.getOpenAtLogin()).to.equal(true);
        const development = create({ packaged: false });
        development.background.setOpenAtLogin(true);
        expect([development.background.getOpenAtLogin(), development.openAtLogin]).to.deep.equal([undefined, false]);
    });

    it('changes nothing on other systems', () => {
        for (const platform of ['win32', 'linux'] as const) {
            const harness = create({ platform, atLogin: true });
            expect([harness.tray, harness.background.staysOpenWithoutWindows(), harness.background.startsWithoutWindow(), harness.background.getOpenAtLogin()])
                .to.deep.equal([undefined, false, false, undefined]);
        }
    });
});
