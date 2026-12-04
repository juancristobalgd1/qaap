// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { inject, injectable } from '@theia/core/shared/inversify';
import { isQaapSshRemoteWindow } from '@theia/qaap-shared-core/lib/browser/qaap-ssh-remote-window';
import { QaapRemoteOpenFolderService } from './qaap-remote-open-folder-service';

/** One entry per browser tab (`sessionStorage`, never `localStorage`): the home was already offered in this window. */
export const QAAP_REMOTE_HOME_OPENED_STORAGE_KEY = 'qaap.remote.homeWorkspaceOffered';

/**
 * A window opened on an SSH server starts without a folder. The Work Hub has no chat without a project (the empty
 * center is by design: the project is where the agent works), so the window would stay blank until the user picks a
 * folder. This opens the server's home as the first project; "Open folder…" switches to the folder the user wants.
 *
 * It runs once per window: if the home cannot be opened the page is not reloaded again and again.
 */
@injectable()
export class QaapRemoteHomeWorkspaceContribution implements FrontendApplicationContribution {

    @inject(QaapRemoteOpenFolderService)
    protected readonly openFolderService: QaapRemoteOpenFolderService;

    /** Whether this window is the one of an SSH server; a field so the tests can set it without a URL. */
    protected readonly remoteWindow: boolean = isQaapSshRemoteWindow();

    protected storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = QaapRemoteHomeWorkspaceContribution.defaultStorage();

    static defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
        try {
            return typeof window === 'undefined' ? undefined : window.sessionStorage;
        } catch {
            return undefined;
        }
    }

    onStart(): void {
        void this.openHome();
    }

    /** Resolves `true` when it asked the window to reload into the server's home. */
    async openHome(): Promise<boolean> {
        if (!this.remoteWindow || this.alreadyOffered()) {
            return false;
        }
        this.markOffered();
        try {
            return await this.openFolderService.openHomeWhenNoFolder();
        } catch (error) {
            console.warn('[qaap-remote] could not open the home directory of the server', error);
            return false;
        }
    }

    protected alreadyOffered(): boolean {
        try {
            return this.storage?.getItem(QAAP_REMOTE_HOME_OPENED_STORAGE_KEY) === '1';
        } catch {
            return false;
        }
    }

    protected markOffered(): void {
        try {
            this.storage?.setItem(QAAP_REMOTE_HOME_OPENED_STORAGE_KEY, '1');
        } catch {
            /* private browsing: the open is a no-op once a folder is open, so a repeat is harmless */
        }
    }
}
