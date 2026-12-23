// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { existsSync } from 'fs-extra';
import { app, type Event as ElectronEvent, type WebContents } from 'electron';
import * as path from 'path';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { WindowSearchParams } from '@theia/core/lib/common/window';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';
import { ElectronMainApplication, type ElectronMainCommandOptions } from '@theia/core/lib/electron-main/electron-main-application';
import { isOSX } from '@theia/core/lib/common/os';
import { QaapRemoteWindowContentsPolicy } from '@theia/qaap-remote-electron/lib/electron-main/qaap-remote-window-contents-policy';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import { QaapDesktopBackground } from './qaap-desktop-background';
import { isQaapMisdirectedNodeLaunch } from './qaap-desktop-second-instance';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';
import childProcess = require('child_process');

/**
 * Raster icon of the product (`resources/media`). BrowserWindow and the macOS dock cannot use the
 * SVG logo the web frontend shows, so the native icon is this PNG.
 */
const QAAP_NATIVE_ICON = path.join('resources', 'media', 'qaap-icon-512.png');

/**
 * Name of the product in the macOS menu bar and the application menu ("About Qaap", "Quit Qaap").
 * Set before any window opens: macOS reads the app name when the menu is built.
 */
const QAAP_PRODUCT_NAME = 'Qaap';

/**
 * macOS title bar with the traffic lights drawn inside the Qaap top bar instead of a separate native
 * title strip. The frontend reserves the space to the right of the lights (see
 * `qaap-electron-macos-titlebar.css`). `y` puts the lights' centre (measured at y ≈ 27.5) on the line where the Work
 * Hub header, the sessions sidebar header and the views panel tab bar centre their controls.
 */
const QAAP_MACOS_TRAFFIC_LIGHT_POSITION = { x: 13, y: 21 };

/**
 * Smallest desktop window. The mobile layout takes over at 767px (`MOBILE_NARROW_VIEWPORT_MEDIA_QUERY`),
 * so the desktop Work Hub and IDE are kept above it with a margin; a restored smaller window grows to this.
 */
const QAAP_MIN_WINDOW_WIDTH = 960;
const QAAP_MIN_WINDOW_HEIGHT = 600;

@injectable()
export class QaapElectronMainApplication extends ElectronMainApplication {

    @inject(QaapRemoteWindowContentsPolicy)
    protected readonly remoteWindowContents: QaapRemoteWindowContentsPolicy;

    @inject(QaapCloudHandoffMainBridge)
    protected readonly cloudHandoffBridge: QaapCloudHandoffMainBridge;

    @inject(QaapDesktopBackground)
    protected readonly background: QaapDesktopBackground;

    /** The start-up command opens no window: macOS started the app at login. */
    protected startWithoutWindow = false;

    /**
     * Desktop ↔ cloud handoff (`QAAP_CLOUD_HANDOFF`): keeps the forked backend's IPC channel so the backend can ask this
     * process to send transfer requests with the link token (`QaapCloudHandoffMainBridge`). Upstream forks inline
     * without exposing the child, so the one `fork` of the backend main is observed and the original restored at once.
     * The channel is attached whether or not `QAAP_CLOUD_HANDOFF` is on: it also carries the running-agent-turns count
     * that "Caffeinate while agents are running" and "Restart automatically on update" need.
     */
    protected override async startBackend(): Promise<number> {
        this.cloudHandoffBridge.installInProcess();
        const originalFork = childProcess.fork;
        const backendMain = this.globals.THEIA_BACKEND_MAIN_PATH;
        const bridge = this.cloudHandoffBridge;
        const observingFork = ((...args: Parameters<typeof childProcess.fork>) => {
            const child = (originalFork as (...forkArgs: unknown[]) => childProcess.ChildProcess).apply(childProcess, args);
            if (args[0] === backendMain) {
                childProcess.fork = originalFork;
                bridge.attachToBackendProcess(child);
            }
            return child;
        }) as typeof childProcess.fork;
        childProcess.fork = observingFork;
        try {
            return await super.startBackend();
        } finally {
            if (childProcess.fork === observingFork) {
                childProcess.fork = originalFork;
            }
        }
    }

    @postConstruct()
    protected initProductName(): void {
        app.setName(QAAP_PRODUCT_NAME);
    }

    /**
     * Upstream blocks only main-frame navigations and opens any `window.open` address in the system browser. A window of an SSH server (JavaScript the
     * server wrote) must not be able to navigate a subframe to `file:` or a custom scheme, or open links with the system without asking: see
     * `QaapRemoteWindowContentsPolicy`, which runs upstream's own handlers unchanged for every other window.
     */
    /**
     * A child the backend meant to run as Node (`process.execPath -e <script>` or `process.execPath <script.js>`) but
     * started without `ELECTRON_RUN_AS_NODE=1` reaches here as a "second instance". Upstream answers every second
     * instance by opening a window, so each such helper used to open an extra Qaap window. Ignore those launches; a
     * real relaunch by the user still opens a window as before.
     */
    protected override async onSecondInstance(event: ElectronEvent, argv: string[], cwd: string, originalArgv: string[]): Promise<void> {
        if (isQaapMisdirectedNodeLaunch(originalArgv)) {
            console.warn('[qaap-desktop] Ignored a Node helper launched as a second app instance (missing ELECTRON_RUN_AS_NODE).');
            return;
        }
        return super.onSecondInstance(event, argv, cwd, originalArgv);
    }

    protected override hookApplicationEvents(): void {
        super.hookApplicationEvents();
        this.background.watchQuit();
    }

    /** Runs right after {@link hookApplicationEvents}, before the backend starts. */
    protected override showInitialWindow(urlToOpen: string | undefined): void {
        this.startWithoutWindow = !urlToOpen && this.background.startsWithoutWindow();
        if (!this.startWithoutWindow) {
            super.showInitialWindow(urlToOpen);
        }
    }

    protected override async handleMainCommand(options: ElectronMainCommandOptions): Promise<void> {
        if (this.startWithoutWindow && !options.secondInstance && !options.file) {
            this.startWithoutWindow = false;
            return;
        }
        this.startWithoutWindow = false;
        return super.handleMainCommand(options);
    }

    /** Closing the last window leaves the app running in the menu bar when that option is on; a real quit still quits. */
    protected override onWindowAllClosed(event: ElectronEvent): void {
        if (this.background.staysOpenWithoutWindows()) {
            return;
        }
        super.onWindowAllClosed(event);
    }

    /** Brings the last used window to the front, or opens one with the previous workspace when none is open. */
    async showMainWindow(): Promise<void> {
        const current = this.activeWindowStack.map(id => this.windows.get(id)).find(candidate => candidate !== undefined)?.window
            ?? [...this.windows.values()][0]?.window;
        if (current && !current.isDestroyed()) {
            if (current.isMinimized()) {
                current.restore();
            }
            current.show();
            current.focus();
            return;
        }
        await this.handleMainCommand({ cwd: process.cwd(), secondInstance: false });
    }

    protected override onWebContentsCreated(event: ElectronEvent, webContents: WebContents): void {
        this.remoteWindowContents.configure(webContents, () => super.onWebContentsCreated(event, webContents));
    }

    /**
     * Loads the window from the backend's own origin, like the browser does. Theia loads the frontend
     * from `file://` and only passes the backend `port`; the Qaap sign-in gate and its `/qaap/api/*`
     * calls, the `/login` and `/media` assets and the token cookie (set for `localhost:<port>`) all need
     * the page to share the backend origin.
     */
    protected override async createWindowUri(params: WindowSearchParams = {}): Promise<URI> {
        if (!('port' in params)) {
            params.port = (await this.backendPort).toString();
        }
        const query = Object.entries(params).map(([name, value]) => `${name}=${value}`).join('&');
        return new URI(`http://localhost:${params.port}/`).withQuery(query);
    }

    protected override resolveApplicationIconPath(): string | undefined {
        const ref = this.config.applicationIcon?.trim();
        // A raster icon named by the app (`IDE_APPLICATION_ICON`, PNG) wins; the web logo is an SVG.
        if (ref && !/^https?:\/\//i.test(ref) && !/\.svg$/i.test(ref)) {
            const candidate = path.isAbsolute(ref) ? ref : path.join(app.getAppPath(), ref.replace(/^\.\//, ''));
            if (existsSync(candidate)) {
                return candidate;
            }
        }
        return findQaapPackageFile('@theia/qaap-product', QAAP_NATIVE_ICON, { startDirectory: app.getAppPath() });
    }

    /**
     * On macOS with the native frame the window keeps its frame but hides the title strip, so the
     * traffic lights sit inside the Qaap top bar. Other platforms and the custom frame are unchanged.
     * Also enables Chromium background throttling and V8 bytecode caching so minimized/occluded
     * desktop windows stop burning 60fps renderer/GPU CPU while idle and warm starts compile faster.
     */
    protected override getDefaultOptions(): TheiaBrowserWindowOptions {
        const base = super.getDefaultOptions();
        const options: TheiaBrowserWindowOptions = {
            ...base,
            minWidth: QAAP_MIN_WINDOW_WIDTH,
            minHeight: QAAP_MIN_WINDOW_HEIGHT,
            webPreferences: {
                ...base.webPreferences,
                backgroundThrottling: true,
                v8CacheOptions: 'code',
            },
        };
        if (isOSX && this.useNativeWindowFrame) {
            return {
                ...options,
                titleBarStyle: 'hiddenInset',
                trafficLightPosition: QAAP_MACOS_TRAFFIC_LIGHT_POSITION
            };
        }
        return options;
    }

    /** Electron does not grow a restored window to `minWidth`, so a smaller saved size is raised here. */
    override async getLastWindowOptions(): Promise<TheiaBrowserWindowOptions> {
        return this.clampToMinimumSize(await super.getLastWindowOptions());
    }

    protected override getDefaultTheiaWindowOptions(): TheiaBrowserWindowOptions {
        return this.clampToMinimumSize(super.getDefaultTheiaWindowOptions());
    }

    protected clampToMinimumSize(options: TheiaBrowserWindowOptions): TheiaBrowserWindowOptions {
        return {
            ...options,
            width: Math.max(options.width ?? 0, QAAP_MIN_WINDOW_WIDTH),
            height: Math.max(options.height ?? 0, QAAP_MIN_WINDOW_HEIGHT)
        };
    }

    protected override async startContributions(): Promise<void> {
        await super.startContributions();
        this.applyDockIcon();
    }

    /** macOS shows the dock icon of the dev Electron binary unless the app sets its own. */
    protected applyDockIcon(): void {
        const icon = this.resolveApplicationIconPath();
        if (process.platform === 'darwin' && icon && app.dock) {
            app.dock.setIcon(icon);
        }
    }
}
