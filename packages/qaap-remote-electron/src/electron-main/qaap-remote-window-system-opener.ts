// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { WebContents } from '@theia/core/electron-shared/electron';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapRemoteElectronRuntime } from './qaap-remote-electron-runtime';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';

/** How long a window is not asked again after the user refused (or closed) a dialog: a page cannot chain dialogs one after the other. */
const REFUSAL_COOLDOWN_MS = 30_000;

/**
 * Opens a link of a window of an SSH server in the system browser, after the user confirmed it in a native dialog of this process.
 *
 * Handing an address to the system (`shell.openExternal`) can start any application registered for its scheme, and the address comes
 * from JavaScript the server wrote. So only `http` / `https` links get there, the dialog names the exact address, its default is
 * Cancel, only one dialog per window is open at a time (a page cannot stack them), and once the user refused one the same window is
 * not asked again for {@link REFUSAL_COOLDOWN_MS} (a page cannot chain them either: a refusal is an answer).
 */
@injectable()
export class QaapRemoteWindowSystemOpener {

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly policy: QaapRemoteWindowIpcPolicy;

    protected readonly asking = new Set<number>();

    /** Window id -> the moment its cooldown ends (after a refusal). */
    protected readonly refusedUntil = new Map<number, number>();

    /** Resolves `true` when the user confirmed and the link was handed to the system. */
    async confirmAndOpen(sender: WebContents | undefined, location: unknown): Promise<boolean> {
        const url = this.policy.externalUrl(location);
        const senderId = sender?.id ?? -1;
        if (!url || this.asking.has(senderId) || this.isCoolingDown(senderId)) {
            return false;
        }
        this.asking.add(senderId);
        try {
            if (!await this.confirm(sender, url)) {
                this.refusedUntil.set(senderId, this.now() + REFUSAL_COOLDOWN_MS);
                return false;
            }
            await this.open(url);
            return true;
        } finally {
            this.asking.delete(senderId);
        }
    }

    /** `true` while `senderId` is inside the cooldown of a refusal; the entry is forgotten once it ends. */
    protected isCoolingDown(senderId: number): boolean {
        const until = this.refusedUntil.get(senderId);
        if (until === undefined) {
            return false;
        }
        if (this.now() < until) {
            return true;
        }
        this.refusedUntil.delete(senderId);
        return false;
    }

    protected now(): number {
        return Date.now();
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
        const { BrowserWindow, dialog } = QaapRemoteElectronRuntime.load();
        const window = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : undefined;
        const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
        return response === 0;
    }

    protected open(url: string): Promise<void> {
        return QaapRemoteElectronRuntime.load().shell.openExternal(url);
    }
}
