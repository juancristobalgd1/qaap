// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { WebContents } from '@theia/core/electron-shared/electron';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';

/**
 * Electron is loaded when a dialog is about to be shown, not when this file is: outside the Electron main process (a unit test, a
 * tool that loads the compiled package) `require('electron')` is only the path of the binary, or throws when it was not downloaded.
 */
function electron(): typeof import('@theia/core/electron-shared/electron') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-extraneous-dependencies
    return require('@theia/core/electron-shared/electron');
}

/**
 * Opens a link of a window of an SSH server in the system browser, after the user confirmed it in a native dialog of this process.
 *
 * Handing an address to the system (`shell.openExternal`) can start any application registered for its scheme, and the address comes
 * from JavaScript the server wrote. So only `http` / `https` links get there, the dialog names the exact address, its default is
 * Cancel, and only one dialog per window is open at a time (a page cannot stack them).
 */
@injectable()
export class QaapRemoteWindowSystemOpener {

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly policy: QaapRemoteWindowIpcPolicy;

    protected readonly asking = new Set<number>();

    /** Resolves `true` when the user confirmed and the link was handed to the system. */
    async confirmAndOpen(sender: WebContents | undefined, location: unknown): Promise<boolean> {
        const url = this.policy.externalUrl(location);
        const senderId = sender?.id ?? -1;
        if (!url || this.asking.has(senderId)) {
            return false;
        }
        this.asking.add(senderId);
        try {
            if (!await this.confirm(sender, url)) {
                return false;
            }
            await this.open(url);
            return true;
        } finally {
            this.asking.delete(senderId);
        }
    }

    protected async confirm(sender: WebContents | undefined, url: string): Promise<boolean> {
        const options = {
            type: 'question' as const,
            title: 'Open link',
            message: 'The window of an SSH server wants to open this link in your browser.',
            detail: url.length > 500 ? `${url.slice(0, 500)}…` : url,
            buttons: ['Open', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            noLink: true
        };
        const { BrowserWindow, dialog } = electron();
        const window = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : undefined;
        const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
        return response === 0;
    }

    protected open(url: string): Promise<void> {
        return electron().shell.openExternal(url);
    }
}
