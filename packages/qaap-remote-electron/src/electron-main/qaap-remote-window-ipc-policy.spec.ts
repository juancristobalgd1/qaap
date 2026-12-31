// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable no-null/no-null */

import { expect } from 'chai';
import * as electronApi from '@theia/core/lib/electron-common/electron-api';
import * as filesystemApi from '@theia/filesystem/lib/electron-common/electron-api';
import { QAAP_REMOTE_WINDOW_IPC_RULES, QaapIpcEventLike, QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';

const LOCAL_PORT = 3000;
const TUNNEL_PORT = 49613;

function policy(localPort: number | 'unknown' = LOCAL_PORT): QaapRemoteWindowIpcPolicy {
    const instance = new QaapRemoteWindowIpcPolicy();
    instance.setLocalPort(localPort === 'unknown' ? undefined : localPort);
    return instance;
}

function event(frameUrl: string | undefined | null, mainFrameUrl: string | undefined = frameUrl ?? undefined): QaapIpcEventLike {
    return { senderFrame: frameUrl === null ? null : { url: frameUrl }, sender: { mainFrame: { url: mainFrameUrl } } };
}

/** Every `CHANNEL_*` Theia's preload can send a window's request on (the core API and the file-system dialogs). */
const THEIA_CHANNELS: string[] = [...Object.entries(electronApi), ...Object.entries(filesystemApi)]
    .filter(([name, value]) => name.startsWith('CHANNEL_') && typeof value === 'string')
    .map(([, value]) => value as string);

describe('QaapRemoteWindowIpcPolicy: which window is the desktop\'s own', () => {

    it('takes Theia\'s window (file://) and the local backend\'s origin for the desktop\'s own window', () => {
        for (const own of ['file:///Applications/Qaap.app/Contents/Resources/app/lib/frontend/index.html?port=3000', `http://localhost:${LOCAL_PORT}/?port=${LOCAL_PORT}#/x`,
            `http://127.0.0.1:${LOCAL_PORT}/`, `http://localhost:${LOCAL_PORT}`]) {
            expect(policy().isLocalPageUrl(own), own).to.equal(true);
            expect(policy().isLocalEvent(event(own)), own).to.equal(true);
        }
    });

    it('takes the window of an SSH server (its tunnel is another port) and every other page for a remote window', () => {
        for (const other of [`http://localhost:${TUNNEL_PORT}/`, `http://127.0.0.1:${TUNNEL_PORT}/?port=${TUNNEL_PORT}`, 'https://localhost:3000/', 'http://evil.example:3000/',
            `http://localhost:${LOCAL_PORT}@evil.example/`, `http://user:pw@localhost:${LOCAL_PORT}/`, `http://localhost:${LOCAL_PORT}.evil.example/`,
            'about:blank', 'data:text/html,x',
            'devtools://devtools/', 'blob:http://localhost:3000/x', '', 'not a url', 'http://localhost/', 'http://localhost:80/x']) {
            expect(policy().isLocalPageUrl(other), other).to.equal(false);
            expect(policy().isLocalEvent(event(other)), other).to.equal(false);
        }
    });

    it('counts a window as the desktop\'s only when BOTH the sending frame and the main frame are the desktop\'s page', () => {
        const local = `http://localhost:${LOCAL_PORT}/`;
        const remote = `http://localhost:${TUNNEL_PORT}/`;
        expect(policy().isLocalEvent(event(local, remote))).to.equal(false);
        expect(policy().isLocalEvent(event(remote, local))).to.equal(false);
        expect(policy().isLocalEvent(event(local, local))).to.equal(true);
    });

    it('fails closed: no sending frame, no main frame, a throwing frame, no known local port', () => {
        expect(policy().isLocalEvent(event(null))).to.equal(false);
        expect(policy().isLocalEvent({ senderFrame: { url: `http://localhost:${LOCAL_PORT}/` } })).to.equal(false);
        expect(policy().isLocalEvent({} as QaapIpcEventLike)).to.equal(false);
        const throwing = { senderFrame: { get url(): string { throw new Error('destroyed'); } }, sender: { mainFrame: { url: `http://localhost:${LOCAL_PORT}/` } } };
        expect(policy().isLocalEvent(throwing as QaapIpcEventLike)).to.equal(false);
        // Before the backend port is known no http page is the desktop's; file:// already is.
        expect(policy('unknown').isLocalPageUrl(`http://localhost:${LOCAL_PORT}/`)).to.equal(false);
        expect(policy('unknown').isLocalPageUrl('file:///x/index.html')).to.equal(true);
    });

    it('classifies a window by the page it shows now', () => {
        const webContents = (url: string) => ({ mainFrame: { url }, getURL: () => url });
        expect(policy().isLocalWebContents(webContents(`http://localhost:${LOCAL_PORT}/`))).to.equal(true);
        expect(policy().isLocalWebContents(webContents(`http://localhost:${TUNNEL_PORT}/`))).to.equal(false);
        expect(policy().isLocalWebContents({ getURL: () => `http://localhost:${LOCAL_PORT}/` })).to.equal(true);
        expect(policy().isLocalWebContents({ getURL: () => { throw new Error('destroyed'); } })).to.equal(false);
    });
});

describe('QaapRemoteWindowIpcPolicy: the IPC rules of a window of an SSH server', () => {

    it('has a rule for every channel Theia\'s preload can use, so a new channel is a decision and not a default', () => {
        const missing = THEIA_CHANNELS.filter(channel => !QAAP_REMOTE_WINDOW_IPC_RULES.has(channel));
        // These travel main -> window, over the IPC connection (routed by path), or are replies on channels the page cannot name.
        const notRequestedByAWindow = [
            electronApi.CHANNEL_INVOKE_MENU, electronApi.CHANNEL_ON_CLOSE_POPUP, electronApi.CHANNEL_ABOUT_TO_CLOSE, electronApi.CHANNEL_OPEN_URL,
            electronApi.CHANNEL_ON_WINDOW_EVENT, electronApi.CHANNEL_REQUEST_SECONDARY_CLOSE, electronApi.CHANNEL_REQUEST_CLOSE, electronApi.CHANNEL_KEYBOARD_LAYOUT_CHANGED,
            electronApi.CHANNEL_IPC_CONNECTION,
            // Main -> window only: the main process sends the secondary window's events to the window that subscribed (`SubscribeSecondaryWindowEvent` is denied).
            electronApi.CHANNEL_ON_SECONDARY_WINDOW_EVENT,
            // Registered per window (not in `onStart`): the reload is checked in `QaapRemoteElectronWindow`, the state report only names the window's own state.
            electronApi.CHANNEL_REQUEST_RELOAD, electronApi.CHANNEL_APP_STATE_CHANGED,
        ];
        expect(missing.filter(channel => !notRequestedByAWindow.includes(channel)), 'channels with no rule').to.deep.equal([]);
    });

    it('denies a channel it does not know', () => {
        expect(policy().ruleFor('SomethingTheiaAddsNextYear')).to.deep.equal({ kind: 'deny', result: undefined });
    });

    it('denies the security token, the clipboard read, revealing a file, devtools of another window, restart, the title style and the native dialogs', () => {
        for (const channel of [electronApi.CHANNEL_GET_SECURITY_TOKEN, electronApi.CHANNEL_ATTACH_SECURITY_TOKEN, electronApi.CHANNEL_READ_CLIPBOARD,
            electronApi.CHANNEL_SHOW_ITEM_IN_FOLDER, electronApi.CHANNEL_OPEN_DEVTOOLS_FOR_WINDOW, electronApi.CHANNEL_RESTART, electronApi.CHANNEL_SET_TITLE_STYLE,
            filesystemApi.CHANNEL_SHOW_OPEN, filesystemApi.CHANNEL_SHOW_SAVE]) {
            expect(policy().ruleFor(channel).kind, channel).to.equal('deny');
        }
    });

    it('denies the backend port: an SSH window already carries its port in its URL, so it never asks for the desktop\'s', () => {
        expect(policy().ruleFor(electronApi.CHANNEL_GET_BACKEND_PORT)).to.deep.equal({ kind: 'deny', result: undefined });
    });

    it('denies subscribing to the events of another window by its name: a window of an SSH server never has a secondary window to watch', () => {
        expect(policy().ruleFor(electronApi.CHANNEL_SUBSCRIBE_SECONDARY_WINDOW_EVENT)).to.deep.equal({ kind: 'deny', result: undefined });
    });

    it('lets a window of an SSH server copy or cut its own selection, only while it has the focus, and never aim the command at another window', () => {
        const rule = policy().ruleFor(electronApi.CHANNEL_COPY_OR_CUT_SELECTION);
        expect(rule.kind).to.equal('allow');
        expect(rule.kind === 'allow' && rule.requiresFocus).to.equal(true);
        expect(sanitize(electronApi.CHANNEL_COPY_OR_CUT_SELECTION, ['copy', 'QaapSecondaryWindow_1'])).to.deep.equal(['copy', undefined]);
        expect(sanitize(electronApi.CHANNEL_COPY_OR_CUT_SELECTION, ['cut', undefined])).to.deep.equal(['cut', undefined]);
    });

    it('drops a copy or cut command that is not one of the two, and anything but a string as the command', () => {
        expect(sanitize(electronApi.CHANNEL_COPY_OR_CUT_SELECTION, ['paste', undefined])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_COPY_OR_CUT_SELECTION, [undefined, undefined])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_COPY_OR_CUT_SELECTION, [{ toString: () => 'copy' }, undefined])).to.equal(undefined);
    });

    it('lets the window of an SSH server hide its menu bar in auto-hide mode, for its own window only', () => {
        expect(sanitize(electronApi.CHANNEL_SET_AUTO_HIDE_MENU_BAR, [true, 'QaapSecondaryWindow_1'])).to.deep.equal([true, undefined]);
        expect(sanitize(electronApi.CHANNEL_SET_AUTO_HIDE_MENU_BAR, ['yes', undefined])).to.equal(undefined);
    });

    it('asks for the focus of the window only where the call acts on the user\'s behalf: writing or copying the clipboard and taking the window\'s focus', () => {
        const focused = [...QAAP_REMOTE_WINDOW_IPC_RULES].filter(([, rule]) => rule.kind === 'allow' && rule.requiresFocus).map(([channel]) => channel).sort();
        expect(focused).to.deep.equal([electronApi.CHANNEL_FOCUS_WINDOW, electronApi.CHANNEL_WRITE_CLIPBOARD, electronApi.CHANNEL_COPY_OR_CUT_SELECTION].sort());
    });

    it('cannot tell the focus of a sender that no window owns, and then says it has none', () => {
        expect(policy().isSenderFocused({ id: 1 })).to.equal(false);
        expect(policy().isSenderFocused(undefined)).to.equal(false);
    });

    it('answers the synchronous denied calls with a value, because a renderer waiting on `sendSync` would never return', () => {
        expect(policy().ruleFor(electronApi.CHANNEL_READ_CLIPBOARD)).to.deep.equal({ kind: 'deny', result: '' });
        expect(policy().ruleFor(electronApi.CHANNEL_GET_SECURITY_TOKEN)).to.deep.equal({ kind: 'deny', result: '' });
        expect(policy().ruleFor(filesystemApi.CHANNEL_SHOW_OPEN)).to.deep.equal({ kind: 'deny', result: [] });
    });

    it('lets the window chrome through: menu, zoom, minimize / maximize / close, full screen, title, theme, writing the clipboard', () => {
        for (const channel of [electronApi.CHANNEL_WC_METADATA, electronApi.CHANNEL_SET_MENU, electronApi.CHANNEL_OPEN_POPUP, electronApi.CHANNEL_CLOSE_POPUP,
            electronApi.CHANNEL_FOCUS_WINDOW, electronApi.CHANNEL_GET_TITLE_STYLE_AT_STARTUP, electronApi.CHANNEL_SET_BACKGROUND_COLOR, electronApi.CHANNEL_SET_THEME,
            electronApi.CHANNEL_MINIMIZE, electronApi.CHANNEL_MAXIMIZE, electronApi.CHANNEL_UNMAXIMIZE, electronApi.CHANNEL_CLOSE, electronApi.CHANNEL_IS_MAXIMIZED,
            electronApi.CHANNEL_IS_FULL_SCREENABLE, electronApi.CHANNEL_IS_FULL_SCREEN, electronApi.CHANNEL_TOGGLE_FULL_SCREEN, electronApi.CHANNEL_TOGGLE_DEVTOOLS,
            electronApi.CHANNEL_GET_ZOOM_LEVEL, electronApi.CHANNEL_SET_ZOOM_LEVEL, electronApi.CHANNEL_WRITE_CLIPBOARD, electronApi.CHANNEL_SET_MENU_BAR_VISIBLE]) {
            expect(policy().ruleFor(channel).kind, channel).to.equal('allow');
        }
    });

    it('sends opening something with the system app to the confirmation dialog', () => {
        expect(policy().ruleFor(electronApi.CHANNEL_OPEN_WITH_SYSTEM_APP).kind).to.equal('system-app');
    });

    function sanitize(channel: string, args: unknown[]): unknown[] | undefined {
        const rule = policy().ruleFor(channel);
        return rule.kind === 'allow' && rule.sanitize ? rule.sanitize(args) : args;
    }

    it('drops the name of the target window, so zoom, focus, menu bar and popups can only act on the calling window', () => {
        expect(sanitize(electronApi.CHANNEL_SET_ZOOM_LEVEL, [1, 'QaapSecondaryWindow_1'])).to.deep.equal([1, undefined]);
        expect(sanitize(electronApi.CHANNEL_FOCUS_WINDOW, ['QaapSecondaryWindow_1'])).to.deep.equal([undefined]);
        expect(sanitize(electronApi.CHANNEL_SET_MENU_BAR_VISIBLE, [false, 'QaapSecondaryWindow_1'])).to.deep.equal([false, undefined]);
        expect(sanitize(electronApi.CHANNEL_OPEN_POPUP, [3, [], 10, 20, 'QaapSecondaryWindow_1'])).to.deep.equal([3, [], 10, 20, undefined]);
    });

    it('drops a call whose arguments would make an Electron call throw (a crash dialog in the main process)', () => {
        expect(sanitize(electronApi.CHANNEL_SET_ZOOM_LEVEL, ['x'])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_SET_ZOOM_LEVEL, [Number.NaN])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_SET_MENU_BAR_VISIBLE, ['yes'])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_OPEN_POPUP, [1, undefined, 0, 0])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_SET_MENU, [1, 'menu'])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_SET_THEME, ['rainbow'])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_SET_BACKGROUND_COLOR, ['url(http://x)'])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_WRITE_CLIPBOARD, [{ toString: () => 'x' }])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_WRITE_CLIPBOARD, ['x'.repeat(5_000_001)])).to.equal(undefined);
        expect(sanitize(electronApi.CHANNEL_SET_THEME, ['dark'])).to.deep.equal(['dark']);
        expect(sanitize(electronApi.CHANNEL_SET_BACKGROUND_COLOR, ['#1e1e1e'])).to.deep.equal(['#1e1e1e']);
        expect(sanitize(electronApi.CHANNEL_WRITE_CLIPBOARD, ['copied text'])).to.deep.equal(['copied text']);
    });

    it('removes menu roles Theia never sends (reload, toggle devtools, close, …) at every level, and keeps the ones it does', () => {
        const menu = policy().sanitizeMenu([
            { label: 'Edit', submenu: [{ label: 'Copy', role: 'copy' }, { label: 'Reload', role: 'reload' }, { label: 'Devtools', role: 'toggleDevTools' }] },
            { label: 'Quit', role: 'quit' },
            { label: 'Close', role: 'close' },
            null, 'junk'
        ]);
        expect(menu).to.deep.equal([
            { label: 'Edit', submenu: [{ label: 'Copy', role: 'copy' }, { label: 'Reload' }, { label: 'Devtools' }] },
            { label: 'Quit', role: 'quit' },
            { label: 'Close' }
        ]);
        expect(policy().sanitizeMenu(undefined)).to.deep.equal([]);
        expect(policy().sanitizeMenu('menu')).to.deep.equal([]);
    });
});

describe('QaapRemoteWindowIpcPolicy: reloading a window onto an address', () => {

    const sshPage = `http://localhost:${TUNNEL_PORT}/?port=${TUNNEL_PORT}`;

    it('lets the desktop\'s own window reload onto any address, as Theia does', () => {
        expect(policy().isReloadAllowed(`http://localhost:${LOCAL_PORT}/`, `http://localhost:${LOCAL_PORT}/?port=${LOCAL_PORT}#/workspace`)).to.equal(true);
        expect(policy().isReloadAllowed('file:///app/index.html?port=3000', 'file:///app/index.html?port=3000#/other')).to.equal(true);
    });

    it('lets a window of an SSH server reload within its own origin (switch folder: same address, another hash or query)', () => {
        expect(policy().isReloadAllowed(sshPage, `http://localhost:${TUNNEL_PORT}/?port=${TUNNEL_PORT}#/home/user/project`)).to.equal(true);
    });

    it('refuses a window of an SSH server a reload onto file:// or the local backend, where it would pass for the desktop\'s window', () => {
        for (const target of ['file:///Applications/Qaap.app/Contents/Resources/app/lib/frontend/index.html?port=3000', 'file:///etc/passwd',
            `http://localhost:${LOCAL_PORT}/`, `http://127.0.0.1:${LOCAL_PORT}/`, `http://localhost:${TUNNEL_PORT + 1}/`, 'https://evil.example/', 'javascript:alert(1)',
            'data:text/html,<script>1</script>', 'not a url', '', `http://localhost:${TUNNEL_PORT}@evil.example/`]) {
            expect(policy().isReloadAllowed(sshPage, target), target).to.equal(false);
        }
    });

    it('refuses a reload from a window whose own address is odd', () => {
        expect(policy().isReloadAllowed('about:blank', `http://localhost:${LOCAL_PORT}/`)).to.equal(false);
        expect(policy().isReloadAllowed('', `http://localhost:${LOCAL_PORT}/`)).to.equal(false);
    });
});

describe('QaapRemoteWindowIpcPolicy: links handed to the system', () => {

    it('accepts http and https links only', () => {
        expect(policy().externalUrl('https://github.com/login/device')).to.equal('https://github.com/login/device');
        expect(policy().externalUrl('http://example.com')).to.equal('http://example.com/');
        for (const other of ['file:///Applications/Calculator.app', 'smb://evil.example/share/x.app', 'ssh://host', 'x-apple.systempreferences:', 'javascript:alert(1)',
            'vscode://x', '/Applications/Calculator.app', 'calc.exe', '', 'https://user:pw@example.com/', 'https://example.com/' + 'a'.repeat(2100),
            undefined, 3, { href: 'https://x' }]) {
            expect(policy().externalUrl(other), String(other)).to.equal(undefined);
        }
    });

    it('describes a value for the log quoted and cut', () => {
        expect(policy().describe('a\nb')).to.equal('"a\\nb"');
        expect(policy().describe('x'.repeat(200))).to.have.length(123);
        expect(policy().describe(undefined)).to.equal('"undefined"');
    });
});
