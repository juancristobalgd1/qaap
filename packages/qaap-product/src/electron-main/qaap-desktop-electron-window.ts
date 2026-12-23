// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { StopReason } from '@theia/core/lib/common/frontend-application-state';
import { QaapRemoteElectronWindow } from '@theia/qaap-remote-electron/lib/electron-main/qaap-remote-electron-window';
import { QaapDesktopBackground } from './qaap-desktop-background';

/**
 * Asks the page before its window closes or reloads, so an unsaved file is not lost. Theia asks only pages loaded from
 * `file://`, and Qaap's come from the local backend's origin (see `QaapElectronMainApplication.createWindowUri`). A refusal
 * also ends the quit it was part of ({@link QaapDesktopBackground}).
 */
@injectable()
export class QaapDesktopElectronWindow extends QaapRemoteElectronWindow {

    @inject(QaapDesktopBackground)
    protected readonly background: QaapDesktopBackground;

    protected override async handleStopRequest(onSafeCallback: () => Promise<unknown>, reason: StopReason): Promise<boolean> {
        if (this.canAskPage() && !await this.checkSafeToStop(reason)) {
            return false;
        }
        return super.handleStopRequest(onSafeCallback, reason);
    }

    /** Only the desktop's own page, loaded and alive: any other would never answer and the window could not be closed. */
    protected canAskPage(): boolean {
        const { webContents } = this.window;
        return this.applicationState === 'ready' && !webContents.isCrashed()
            && webContents.getURL().startsWith('http:') && this.ipcPolicy.isLocalWebContents(webContents);
    }

    protected override async checkSafeToStop(reason: StopReason): Promise<boolean> {
        const safe = await super.checkSafeToStop(reason);
        if (!safe) {
            this.background.quitCancelled();
        }
        return safe;
    }
}
