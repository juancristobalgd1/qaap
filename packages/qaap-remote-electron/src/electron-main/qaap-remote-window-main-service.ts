// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { WebContents } from '@theia/core/electron-shared/electron';
import { NewWindowOptions, WindowSearchParams } from '@theia/core/lib/common/window';
import { ElectronMainWindowService } from '@theia/core/lib/electron-common/electron-main-window-service';
import { QaapRemoteWindowSystemOpener } from './qaap-remote-window-system-opener';

/**
 * Theia's `/services/electron-window` service as ONE window of an SSH server gets it. The real service (`ElectronMainWindowServiceImpl`)
 * trusts its caller: it opens any address in the system app, loads any address in a new window that has Theia's preload, and closes any
 * window by its id. For the window of an SSH server, whose JavaScript the server wrote, that becomes:
 * - `openNewWindow(url, { external })`: the link goes to the system browser, only if it is http(s) and the user confirms it in a native
 *   dialog. A new Qaap window is opened only for an address on the window's OWN origin (the same server).
 * - `openNewDefaultWindow`: not available. It would open a window of the desktop's own backend with parameters the page chose.
 * - `closeWindow(id)`: only the window's own id, so a page cannot close the desktop's other windows.
 */
export class QaapRemoteWindowMainService implements ElectronMainWindowService {

    constructor(
        protected readonly sender: WebContents,
        protected readonly delegate: ElectronMainWindowService,
        protected readonly opener: QaapRemoteWindowSystemOpener,
        protected readonly describe: (value: unknown) => string
    ) { }

    openNewWindow(url: string, options?: NewWindowOptions): undefined {
        if (options?.external) {
            this.opener.confirmAndOpen(this.sender, url).catch(() => undefined);
            return undefined;
        }
        if (this.isOwnOrigin(url)) {
            this.delegate.openNewWindow(url, {});
        } else {
            this.refuse(`openNewWindow ${this.describe(url)}`);
        }
        return undefined;
    }

    openNewDefaultWindow(_params?: WindowSearchParams): Promise<number> {
        this.refuse('openNewDefaultWindow');
        return Promise.reject(new Error('A new window cannot be opened from the window of an SSH server.'));
    }

    closeWindow(windowId: number): void {
        if (windowId === this.sender.id) {
            this.delegate.closeWindow(windowId);
        } else {
            this.refuse('closeWindow of another window');
        }
    }

    /** `true` when `url` is an http(s) address on the same origin as the page this window shows. */
    protected isOwnOrigin(url: unknown): boolean {
        try {
            const target = new URL(String(url));
            const own = new URL(this.sender.getURL());
            return (target.protocol === 'http:' || target.protocol === 'https:') && target.origin === own.origin;
        } catch {
            return false;
        }
    }

    protected refuse(what: string): void {
        console.warn(`[qaap-remote] Refused ${what} from a window of an SSH server.`);
    }
}
