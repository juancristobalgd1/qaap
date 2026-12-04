// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { HandlerDetails, Session, WebContents, WindowOpenHandlerResponse } from '@theia/core/electron-shared/electron';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { QaapRemoteElectronRuntime } from './qaap-remote-electron-runtime';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';
import { QaapRemoteWindowSystemOpener } from './qaap-remote-window-system-opener';

/** The `setWindowOpenHandler` callback of Electron. */
type QaapWindowOpenHandler = (details: HandlerDetails) => WindowOpenHandlerResponse;

/** What a navigation event of a frame carries (`will-frame-navigate` and `will-redirect` both have all of it). */
interface QaapFrameNavigation {
    readonly url: string;
    readonly isMainFrame: boolean;
    preventDefault(): void;
}

/**
 * The only permissions a window of an SSH server keeps: full screen (a preview going full screen) and writing to the clipboard that Chromium
 * sanitizes (copying in a terminal or an editor). Everything else Electron can be asked for is refused: reading the clipboard, microphone, camera,
 * screen capture, geolocation, notifications, MIDI, devices, handing a link to the system (`openExternal`), file handles, the unknown ones.
 */
const REMOTE_WINDOW_PERMISSIONS: ReadonlySet<string> = new Set(['fullscreen', 'clipboard-sanitized-write']);

/** Minimum time between two log lines of the same kind: a page that keeps trying must not flood the log. */
const LOG_INTERVAL_MS = 60_000;

/**
 * What the Electron main process lets the PAGE of a window of an SSH server do on this computer, beyond the IPC of Theia's preload (see
 * {@link QaapRemoteWindowIpcPolicy}): the page is JavaScript the server wrote, and Electron approves by default every permission it asks for,
 * lets a subframe navigate to any scheme, and opens a link of `window.open` in the system browser without asking.
 *
 * - **Permissions** (`session.defaultSession`, request AND check handlers): a window that shows the desktop's own page (see
 *   {@link QaapRemoteWindowIpcPolicy.isLocalWebContents}) is granted everything, as before (dictation, notifications, the clipboard of the app);
 *   a window of an SSH server only {@link REMOTE_WINDOW_PERMISSIONS}. A frame of a local window that is not a local page (the requesting URL) is
 *   confined too. Web contents that are not a window of the app (the views of the embedded Browser, DevTools) are not touched: the page of an SSH
 *   window cannot create them (its IPC to the services that do is denied).
 * - **Frame navigation** (`will-frame-navigate`, `will-redirect`): a window of an SSH server cannot navigate any frame, the main one included, to
 *   `file:`, `smb:`, a scheme an application registered or `data:`. `http(s)` stays (the page's own app, its previews and webviews), and so do
 *   `about:blank` / `about:srcdoc` / `blob:` documents of a subframe, which are the page's own content and start nothing. The upstream
 *   `will-navigate` only covers the main frame.
 * - **`window.open`** / `<a target=_blank>`: the window of an SSH server never opens a window or the system browser by itself; an http(s) address without
 *   credentials goes to {@link QaapRemoteWindowSystemOpener}'s native confirmation, everything else is dropped. Local windows keep upstream's handler.
 *
 * Which window is which is decided when the event happens, from the page the window shows then (`isLocalWebContents`), never from anything the page says.
 */
@injectable()
export class QaapRemoteWindowContentsPolicy implements ElectronMainApplicationContribution {

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly ipcPolicy: QaapRemoteWindowIpcPolicy;

    @inject(QaapRemoteWindowSystemOpener)
    protected readonly systemOpener: QaapRemoteWindowSystemOpener;

    protected readonly lastLog = new Map<string, number>();

    /** Runs after the app is ready, before any window loads a page: `session.defaultSession` is the session of every window of the app. */
    onStart(): void {
        this.installPermissionHandlers(QaapRemoteElectronRuntime.load().session.defaultSession);
    }

    /**
     * Nothing else in this repository sets a permission handler (Electron approves everything without one), so there is no upstream handler to
     * chain; whoever adds one later replaces this one and must call {@link isPermissionGranted} first.
     */
    installPermissionHandlers(session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>): void {
        session.setPermissionRequestHandler((webContents, permission, callback, details) => {
            let granted = false;
            try {
                granted = this.isPermissionGranted(webContents, permission, details?.requestingUrl);
            } catch {
                granted = false;
            }
            callback(granted);
        });
        session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
            try {
                return this.isPermissionGranted(webContents, permission, details?.requestingUrl || requestingOrigin);
            } catch {
                return false;
            }
        });
    }

    /**
     * Whether `permission` is given to the page at `requestingUrl` of `webContents`. `webContents` is `null` for what has no window (a worker): then
     * only a local requesting page counts, and an unknown one does not.
     */
    isPermissionGranted(webContents: WebContents | null, permission: string, requestingUrl: string | undefined): boolean {
        if (webContents && !this.isWindowContents(webContents)) {
            return true;
        }
        const windowIsLocal = webContents ? this.ipcPolicy.isLocalWebContents(webContents) : true;
        const frameIsLocal = requestingUrl ? this.ipcPolicy.isLocalPageUrl(requestingUrl) : webContents !== null;
        if (windowIsLocal && frameIsLocal) {
            return true;
        }
        if (REMOTE_WINDOW_PERMISSIONS.has(permission)) {
            return true;
        }
        this.warnOnce(`permission ${permission}`, `[qaap-remote] Refused the permission ${this.ipcPolicy.describe(permission)} to a window of an SSH server.`);
        return false;
    }

    /** Whether a frame of `webContents` may navigate to `url`; `false` only for a window of an SSH server and an address it must not reach. */
    isFrameNavigationAllowed(webContents: WebContents, url: string, isMainFrame: boolean): boolean {
        if (!this.isConfined(webContents)) {
            return true;
        }
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return false;
        }
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return true;
        }
        return !isMainFrame && (parsed.protocol === 'blob:' || (parsed.protocol === 'about:' && (parsed.pathname === 'blank' || parsed.pathname === 'srcdoc')));
    }

    /**
     * Puts the rules on `webContents` right after Electron created it. `registerUpstreamHandlers` is upstream's `onWebContentsCreated`: it sets the
     * window open handler of the app (secondary windows, links), which Electron lets exactly one function own and does not let anyone read back. So
     * the call is made with `setWindowOpenHandler` capturing what upstream registers, and the handler that is really set decides for a window of an
     * SSH server and hands the call to upstream's for any other.
     */
    configure(webContents: WebContents, registerUpstreamHandlers: () => void): void {
        let upstream: QaapWindowOpenHandler | undefined;
        const target = webContents as unknown as Record<string, unknown>;
        const own = Object.getOwnPropertyDescriptor(webContents, 'setWindowOpenHandler');
        target.setWindowOpenHandler = (handler: QaapWindowOpenHandler) => { upstream = handler; };
        try {
            registerUpstreamHandlers();
        } finally {
            if (own) {
                Object.defineProperty(webContents, 'setWindowOpenHandler', own);
            } else {
                delete target.setWindowOpenHandler;
            }
        }
        webContents.setWindowOpenHandler(details => this.handleWindowOpen(webContents, details, upstream));
        webContents.on('will-frame-navigate', navigation => this.guardNavigation(webContents, navigation));
        webContents.on('will-redirect', navigation => this.guardNavigation(webContents, navigation));
    }

    protected guardNavigation(webContents: WebContents, navigation: QaapFrameNavigation): void {
        let allowed = false;
        try {
            allowed = this.isFrameNavigationAllowed(webContents, navigation.url, navigation.isMainFrame);
        } catch {
            allowed = false;
        }
        if (!allowed) {
            navigation.preventDefault();
            this.warnOnce('navigation', `[qaap-remote] Refused a navigation to ${this.ipcPolicy.describe(navigation.url)} in a window of an SSH server.`);
        }
    }

    protected handleWindowOpen(webContents: WebContents, details: HandlerDetails, upstream: QaapWindowOpenHandler | undefined): WindowOpenHandlerResponse {
        if (this.isConfined(webContents)) {
            const url = this.ipcPolicy.externalUrl(details.url);
            if (url) {
                this.systemOpener.confirmAndOpen(webContents, url).catch(() => undefined);
            } else {
                this.warnOnce('window-open', `[qaap-remote] Dropped a window.open to ${this.ipcPolicy.describe(details.url)} from a window of an SSH server.`);
            }
            return { action: 'deny' };
        }
        // Upstream always sets one; with none, a window that may open nothing is the safe answer.
        return upstream ? upstream(details) : { action: 'deny' };
    }

    /** `true` for a window of the app that shows a page that is not the desktop's: the window of an SSH server (or one that shows nothing yet). */
    isConfined(webContents: WebContents): boolean {
        return this.isWindowContents(webContents) && !this.ipcPolicy.isLocalWebContents(webContents);
    }

    /** `true` when `webContents` is the page of a `BrowserWindow` (not a view in it, DevTools or a webview); fails closed (a window) when it cannot be told. */
    protected isWindowContents(webContents: WebContents): boolean {
        try {
            return QaapRemoteElectronRuntime.load().BrowserWindow.fromWebContents(webContents)?.webContents.id === webContents.id;
        } catch {
            return true;
        }
    }

    protected warnOnce(key: string, message: string): void {
        const now = Date.now();
        if (now - (this.lastLog.get(key) ?? 0) < LOG_INTERVAL_MS) {
            return;
        }
        this.lastLog.set(key, now);
        console.warn(message);
    }
}
