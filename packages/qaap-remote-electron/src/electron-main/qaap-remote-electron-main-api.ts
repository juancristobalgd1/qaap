// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ipcMain, WebContents, MenuItemConstructorOptions } from '@theia/core/electron-shared/electron';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MaybePromise } from '@theia/core/lib/common/types';
import { InternalMenuDto } from '@theia/core/lib/electron-common/electron-api';
import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaMainApi } from '@theia/core/lib/electron-main/electron-api-main';
import { ElectronApi } from '@theia/filesystem/lib/electron-main/electron-api-main';
import { QaapRemoteWindowIpcGuard } from './qaap-remote-window-ipc-guard';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';

/**
 * Theia's IPC of the window chrome (`window.electronTheiaCore`), with the rules for a window of an SSH server in front of it: see
 * {@link QaapRemoteWindowIpcPolicy} and {@link QAAP_REMOTE_WINDOW_IPC_RULES}. Everything Theia registers in `onStart` goes through the
 * guard, so a channel Theia adds later is denied to an SSH window until the table says otherwise.
 */
@injectable()
export class QaapTheiaMainApi extends TheiaMainApi {

    @inject(QaapRemoteWindowIpcGuard)
    protected readonly ipcGuard: QaapRemoteWindowIpcGuard;

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly ipcPolicy: QaapRemoteWindowIpcPolicy;

    override onStart(application: ElectronMainApplication): MaybePromise<void> {
        return this.ipcGuard.guardRegistrations(ipcMain, () => super.onStart(application));
    }

    /** A window of an SSH server cannot ask for a menu role Theia never sends (reload, toggle devtools, …). */
    override fromMenuDto(sender: WebContents, menuId: number, menuDto: InternalMenuDto[]): MenuItemConstructorOptions[] {
        return super.fromMenuDto(sender, menuId, this.ipcPolicy.isLocalWebContents(sender) ? menuDto : this.ipcPolicy.sanitizeMenu(menuDto));
    }
}

/** The native open / save dialogs of this computer (`window.electronTheiaFilesystem`), behind the same guard: an SSH window browses the server instead. */
@injectable()
export class QaapElectronFilesystemApi extends ElectronApi {

    @inject(QaapRemoteWindowIpcGuard)
    protected readonly ipcGuard: QaapRemoteWindowIpcGuard;

    override onStart(application: ElectronMainApplication): MaybePromise<void> {
        return this.ipcGuard.guardRegistrations(ipcMain, () => super.onStart(application));
    }
}
