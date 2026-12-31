// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { WebContents } from '@theia/core/electron-shared/electron';
import { injectable } from '@theia/core/shared/inversify';
import type { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { QaapRemoteElectronRuntime } from './qaap-remote-electron-runtime';
import {
    CHANNEL_ATTACH_SECURITY_TOKEN, CHANNEL_CLOSE, CHANNEL_CLOSE_POPUP, CHANNEL_FOCUS_WINDOW, CHANNEL_GET_SECURITY_TOKEN,
    CHANNEL_GET_TITLE_STYLE_AT_STARTUP, CHANNEL_GET_ZOOM_LEVEL, CHANNEL_IS_FULL_SCREEN, CHANNEL_IS_FULL_SCREENABLE, CHANNEL_IS_MAXIMIZED,
    CHANNEL_MAXIMIZE, CHANNEL_MINIMIZE, CHANNEL_OPEN_DEVTOOLS_FOR_WINDOW, CHANNEL_OPEN_POPUP, CHANNEL_OPEN_WITH_SYSTEM_APP,
    CHANNEL_READ_CLIPBOARD, CHANNEL_RESTART, CHANNEL_SET_BACKGROUND_COLOR, CHANNEL_SET_MENU, CHANNEL_SET_MENU_BAR_VISIBLE,
    CHANNEL_SET_THEME, CHANNEL_SET_TITLE_STYLE, CHANNEL_SET_ZOOM_LEVEL, CHANNEL_SHOW_ITEM_IN_FOLDER, CHANNEL_TOGGLE_DEVTOOLS,
    CHANNEL_TOGGLE_FULL_SCREEN, CHANNEL_UNMAXIMIZE, CHANNEL_UPDATE_RECENT_WORKSPACES, CHANNEL_WC_METADATA, CHANNEL_WRITE_CLIPBOARD, InternalMenuDto, MenuRole,
    CHANNEL_COPY_OR_CUT_SELECTION, CHANNEL_GET_BACKEND_PORT, CHANNEL_SET_AUTO_HIDE_MENU_BAR, CHANNEL_SUBSCRIBE_SECONDARY_WINDOW_EVENT
} from '@theia/core/lib/electron-common/electron-api';
import { CHANNEL_SHOW_OPEN, CHANNEL_SHOW_SAVE } from '@theia/filesystem/lib/electron-common/electron-api';

/** What the main process does with a call of a window of an SSH server on one IPC channel. */
export type QaapRemoteWindowIpcRule =
    /**
     * The call goes through to Theia's handler, which acts on the calling window only; `sanitize` may rewrite its arguments, or return `undefined` to drop the call.
     * With `requiresFocus` the call is dropped unless the calling window is the one the user is looking at: what it does is only meant for a user who is there
     * (a window in the background that puts text on the clipboard is paste-jacking, one that takes the focus is stealing it).
     */
    | { readonly kind: 'allow'; readonly sanitize?: (args: unknown[]) => unknown[] | undefined; readonly requiresFocus?: boolean }
    /** The call never reaches Theia's handler: a synchronous caller gets `result` back (it would block forever with no answer), an invoking one resolves with it. */
    | { readonly kind: 'deny'; readonly result?: unknown }
    /** The call opens a link with the system app: only after the user confirmed it in a native dialog (`QaapRemoteWindowSystemOpener`). */
    | { readonly kind: 'system-app' };

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The menu roles Theia itself sends (`MenuRole`); an SSH window cannot ask for any other (`reload`, `toggleDevTools`, `close`, …). */
const ALLOWED_MENU_ROLES: ReadonlySet<string> = new Set<MenuRole>([
    'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'about', 'services', 'hide', 'hideOthers', 'unhide', 'quit'
]);

const THEME_MODES: ReadonlySet<unknown> = new Set(['light', 'dark', 'system']);

/** Largest text a window may put on the clipboard; far above anything copied in an editor or a terminal. */
const MAX_CLIPBOARD_TEXT_LENGTH = 5_000_000;

/** Longest link the user is asked about. */
const MAX_EXTERNAL_URL_LENGTH = 2048;

/** What stands in for the security token a window of an SSH server never gets (`getSecurityToken()` returns the token's value as a string): a token with no authority. */
const NO_SECURITY_TOKEN = '';

function allow(sanitize?: (args: unknown[]) => unknown[] | undefined, requiresFocus?: boolean): QaapRemoteWindowIpcRule {
    return { kind: 'allow', sanitize, requiresFocus };
}

function deny(result?: unknown): QaapRemoteWindowIpcRule {
    return { kind: 'deny', result };
}

/** `args` with the target-window name (which would aim the call at ANOTHER window) cleared, and everything before it kept. */
function withoutWindowName(index: number, check: (args: unknown[]) => boolean = () => true): (args: unknown[]) => unknown[] | undefined {
    return args => {
        if (!check(args)) {
            return undefined;
        }
        const copy = args.slice();
        copy[index] = undefined;
        return copy;
    };
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * What a window of an SSH server may ask of the main process through the Electron IPC of Theia's preload, by channel.
 *
 * The window's JavaScript comes from the server. The preload exposes a fixed API (`window.electronTheiaCore`); the page cannot
 * send an arbitrary channel, only call those functions with arguments of its choice. So this is a closed table over that
 * API: a channel that is not in it (one a future Theia adds) is denied.
 *
 * Allowed, because the window's chrome needs them and each acts on the CALLING window only (the optional target-window name
 * is dropped, so none can reach another window): application menu and popups, window focus, title bar style at startup,
 * zoom, minimize / maximize / close, full screen, devtools of its own page, background colour, theme, writing the clipboard.
 * Their arguments are checked, because several Electron calls throw on bad input and a throw in the main process is a
 * crash dialog for the user. Writing the clipboard and taking the window's focus are further limited to the window the user is looking at
 * (`requiresFocus`): a window in the background cannot overwrite the clipboard (paste-jacking) or pull the focus to itself.
 *
 * Denied, with what the page gets instead:
 * - `GetSecurityToken` / `AttachSecurityToken`: the token that authenticates a window to the desktop's local backend; an SSH
 *   window reaches that backend for three services only and with the session cookie the desktop attached, never with the token in hand.
 * - `ReadClipboard`: whatever the user copied last (a password, a token) is not for the server. Pasting with the keyboard or the
 *   Edit menu still works: the browser pastes into the focused field without this call.
 * - `ShowItemInFolder`: the paths of an SSH window are the server's, not this computer's.
 * - `UpdateRecentWorkspaces`: fills this computer's Windows jump list; the folders of an SSH window are the server's.
 * - `OpenDevtoolsForWindow`: names ANOTHER window.
 * - `Restart` / `SetTitleStyle`: restarting the whole app and changing a setting that is stored for every window.
 * - `ShowOpenDialog` / `ShowSaveDialog` (file system): a native dialog of THIS computer; an SSH window browses the server's files with its own dialog.
 * - `OpenWithSystemApp`: only for http(s) links and only after a native confirmation (`system-app`).
 */
export const QAAP_REMOTE_WINDOW_IPC_RULES: ReadonlyMap<string, QaapRemoteWindowIpcRule> = new Map<string, QaapRemoteWindowIpcRule>([
    [CHANNEL_WC_METADATA, allow()],
    [CHANNEL_SET_MENU, allow(args => (args[1] === undefined || Array.isArray(args[1])) ? args : undefined)],
    [CHANNEL_SET_MENU_BAR_VISIBLE, allow(withoutWindowName(1, args => typeof args[0] === 'boolean'))],
    [CHANNEL_SET_AUTO_HIDE_MENU_BAR, allow(withoutWindowName(1, args => typeof args[0] === 'boolean'))],
    [CHANNEL_OPEN_POPUP, allow(withoutWindowName(4, args => isFiniteNumber(args[0]) && Array.isArray(args[1]) && isFiniteNumber(args[2]) && isFiniteNumber(args[3])))],
    [CHANNEL_CLOSE_POPUP, allow()],
    [CHANNEL_FOCUS_WINDOW, allow(withoutWindowName(0), true)],
    [CHANNEL_GET_TITLE_STYLE_AT_STARTUP, allow()],
    [CHANNEL_SET_BACKGROUND_COLOR, allow(args => typeof args[0] === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(args[0]) ? args : undefined)],
    [CHANNEL_SET_THEME, allow(args => THEME_MODES.has(args[0]) ? args : undefined)],
    [CHANNEL_MINIMIZE, allow()],
    [CHANNEL_MAXIMIZE, allow()],
    [CHANNEL_UNMAXIMIZE, allow()],
    [CHANNEL_CLOSE, allow()],
    [CHANNEL_IS_MAXIMIZED, allow()],
    [CHANNEL_IS_FULL_SCREENABLE, allow()],
    [CHANNEL_IS_FULL_SCREEN, allow()],
    [CHANNEL_TOGGLE_FULL_SCREEN, allow()],
    [CHANNEL_TOGGLE_DEVTOOLS, allow()],
    [CHANNEL_GET_ZOOM_LEVEL, allow()],
    [CHANNEL_SET_ZOOM_LEVEL, allow(withoutWindowName(1, args => isFiniteNumber(args[0])))],
    [CHANNEL_WRITE_CLIPBOARD, allow(args => typeof args[0] === 'string' && args[0].length <= MAX_CLIPBOARD_TEXT_LENGTH ? args : undefined, true)],
    [CHANNEL_COPY_OR_CUT_SELECTION, allow(withoutWindowName(1, args => args[0] === 'copy' || args[0] === 'cut'), true)],
    [CHANNEL_GET_SECURITY_TOKEN, deny(NO_SECURITY_TOKEN)],
    [CHANNEL_ATTACH_SECURITY_TOKEN, deny()],
    [CHANNEL_GET_BACKEND_PORT, deny()],
    [CHANNEL_READ_CLIPBOARD, deny('')],
    [CHANNEL_SHOW_ITEM_IN_FOLDER, deny()],
    [CHANNEL_OPEN_DEVTOOLS_FOR_WINDOW, deny()],
    [CHANNEL_RESTART, deny()],
    [CHANNEL_SET_TITLE_STYLE, deny()],
    [CHANNEL_SUBSCRIBE_SECONDARY_WINDOW_EVENT, deny()],
    [CHANNEL_UPDATE_RECENT_WORKSPACES, deny()],
    [CHANNEL_SHOW_OPEN, deny([])],
    [CHANNEL_SHOW_SAVE, deny()],
    [CHANNEL_OPEN_WITH_SYSTEM_APP, { kind: 'system-app' }],
]);

/** The part of an IPC event the policy looks at (an Electron `IpcMainEvent` / `IpcMainInvokeEvent` has all of it). */
export interface QaapIpcEventLike {
    readonly sender?: { readonly mainFrame?: { readonly url?: string } };
    readonly senderFrame?: { readonly url?: string } | null;
}

/**
 * Tells the desktop's own window from the window of an SSH server in the Electron main process, and holds the rules for the latter.
 *
 * The page's URL decides, never anything the page says: Electron reports the URL of the frame that sent the IPC message. The
 * desktop's own pages are `file://` (Theia's window) and the local backend's origin (`http://localhost:<its port>`, the window Qaap
 * loads, see `QaapElectronMainApplication.createWindowUri`). A window of an SSH server is served by the REMOTE backend through a
 * tunnel (`http://localhost:<tunnel port>`), so it is on another port, and everything that is not clearly the desktop's page
 * (another port, another host, `about:blank` popups the page opens, no frame at all) is treated as a window of an SSH server.
 */
@injectable()
export class QaapRemoteWindowIpcPolicy implements ElectronMainApplicationContribution {

    protected localPort: number | undefined;

    onStart(application: ElectronMainApplication): void {
        // No window loads a page before the contributions started, so the port is known by the time any IPC arrives.
        application.backendPort.then(port => this.setLocalPort(port), () => undefined);
    }

    /** The port of the desktop's local backend. Until it is known no `http` page is the desktop's (only `file://` is). */
    setLocalPort(port: number | undefined): void {
        this.localPort = port;
    }

    /** `true` when `url` is a page of the desktop's own window: `file://`, or the local backend's origin on loopback. */
    isLocalPageUrl(url: unknown): boolean {
        if (typeof url !== 'string') {
            return false;
        }
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return false;
        }
        if (parsed.protocol === 'file:') {
            return true;
        }
        if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username !== '' || parsed.password !== '') {
            return false;
        }
        return this.localPort !== undefined && Number(parsed.port || 80) === this.localPort;
    }

    /**
     * `true` when the IPC message comes from the desktop's own window. Both the frame that sent it and the main frame of its window must
     * be the desktop's page; whatever is missing (a destroyed frame) counts against it.
     */
    isLocalEvent(event: QaapIpcEventLike): boolean {
        try {
            return this.isLocalPageUrl(event.senderFrame?.url) && this.isLocalPageUrl(event.sender?.mainFrame?.url);
        } catch {
            return false;
        }
    }

    /** `true` when the window shown by `webContents` currently shows the desktop's own page. */
    isLocalWebContents(webContents: { getURL?(): string; readonly mainFrame?: { readonly url?: string } }): boolean {
        try {
            return this.isLocalPageUrl(webContents.mainFrame?.url ?? webContents.getURL?.());
        } catch {
            return false;
        }
    }

    ruleFor(channel: string): QaapRemoteWindowIpcRule {
        return QAAP_REMOTE_WINDOW_IPC_RULES.get(channel) ?? deny();
    }

    /** `true` when the window that owns `sender` is the one with the keyboard focus right now; fails closed when it cannot be told. */
    isSenderFocused(sender: unknown): boolean {
        try {
            return QaapRemoteElectronRuntime.load().BrowserWindow.fromWebContents(sender as WebContents)?.isFocused() === true;
        } catch {
            return false;
        }
    }

    /**
     * Whether a window showing `currentUrl` may be reloaded onto `newUrl` (`electronTheiaCore.requestReload(newUrl)`: the MAIN process loads the
     * address, which Chromium would refuse a page to do itself, for `file://`). The desktop's own window may go anywhere, as upstream. A window
     * of an SSH server may only reload within its own origin: onto `file://` or the local backend's origin it would turn into the
     * desktop's window, with that window's powers. Reloading the same URL (`newUrl` omitted) is always fine and does not come here.
     */
    isReloadAllowed(currentUrl: string, newUrl: string): boolean {
        if (this.isLocalPageUrl(currentUrl)) {
            return true;
        }
        try {
            const current = new URL(currentUrl);
            const target = new URL(newUrl);
            return (target.protocol === 'http:' || target.protocol === 'https:') && target.origin === current.origin;
        } catch {
            return false;
        }
    }

    /** `location` as a link to hand to the system browser: http(s) only, no credentials, bounded; `undefined` when it is anything else. */
    externalUrl(location: unknown): string | undefined {
        if (typeof location !== 'string' || location.length === 0 || location.length > MAX_EXTERNAL_URL_LENGTH) {
            return undefined;
        }
        try {
            const parsed = new URL(location);
            if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
                return undefined;
            }
            return parsed.toString();
        } catch {
            return undefined;
        }
    }

    /** The menu of an SSH window with every `role` Theia itself never sends removed; anything that is not a list of items is no menu. */
    sanitizeMenu(menu: unknown): InternalMenuDto[] {
        if (!Array.isArray(menu)) {
            return [];
        }
        return menu.filter(item => typeof item === 'object' && item !== null).map((item: InternalMenuDto) => {
            const { role, submenu, ...rest } = item;
            const copy: InternalMenuDto = { ...rest };
            if (typeof role === 'string' && ALLOWED_MENU_ROLES.has(role)) {
                copy.role = role;
            }
            if (submenu !== undefined) {
                copy.submenu = this.sanitizeMenu(submenu);
            }
            return copy;
        });
    }

    /** `path` (an IPC channel or a service path) as it is written to a log: it comes from the window, so it is cut, quoted and printable. */
    describe(value: unknown): string {
        const text = typeof value === 'string' ? value : typeof value;
        return JSON.stringify(text.length > 120 ? `${text.slice(0, 120)}…` : text);
    }
}
