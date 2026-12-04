// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { TheiaElectronWindow } from '@theia/core/lib/electron-main/theia-electron-window';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';

/**
 * `electronTheiaCore.requestReload(newUrl)` asks the MAIN process to load an address in the window, which Chromium would not let a page
 * do for `file://`. A window of an SSH server could use it to turn itself into the desktop's own window (`file://` or the local backend's
 * origin) and borrow that window's powers; it may only reload within its own origin. The desktop's own window keeps reloading anywhere,
 * as upstream. A reload of the same URL (no address) is not affected.
 */
@injectable()
export class QaapRemoteElectronWindow extends TheiaElectronWindow {

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly ipcPolicy: QaapRemoteWindowIpcPolicy;

    protected override reload(newUrl?: string): void {
        if (newUrl !== undefined && !this.ipcPolicy.isReloadAllowed(this.window.webContents.getURL(), String(newUrl))) {
            console.warn(`[qaap-remote] Refused a reload onto ${this.ipcPolicy.describe(newUrl)} from a window of an SSH server.`);
            return;
        }
        super.reload(newUrl);
    }
}
