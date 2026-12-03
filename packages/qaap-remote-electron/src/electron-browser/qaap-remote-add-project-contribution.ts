// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapAddProjectActionRegistry, qaapAddProjectActions } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import { isQaapSshRemoteWindow } from '@theia/qaap-shared-core/lib/browser/qaap-ssh-remote-window';
import { QAAP_REMOTE_SSH_ENABLED_PREFERENCE } from '../common/qaap-remote-ssh-preferences';
import { QaapRemoteOpenFolderService } from './qaap-remote-open-folder-service';
import { QaapRemoteServerPicker } from './qaap-remote-server-picker';

export const QAAP_OPEN_SSH_SERVER_ACTION_ID = 'qaap.remote.ssh.openServer';
export const QAAP_OPEN_SSH_FOLDER_ACTION_ID = 'qaap.remote.ssh.openFolder';

/**
 * Adds the remote entries to the project picker's "Add" section (the Work Hub and composer menus render whatever
 * is registered in `qaap-shared-core`).
 *
 * - In the local desktop window: "Open SSH server…", registered only while `qaap.remote.ssh.enabled` is on.
 * - In the window of an SSH server: "Open folder…" instead, which browses the server. "Open SSH server…" is not
 *   offered there, because a connection started from a connection would nest one server inside another.
 */
@injectable()
export class QaapRemoteAddProjectContribution implements FrontendApplicationContribution {

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    @inject(QaapRemoteServerPicker)
    protected readonly picker: QaapRemoteServerPicker;

    @inject(QaapRemoteOpenFolderService)
    protected readonly openFolderService: QaapRemoteOpenFolderService;

    /** The registry the menus read; a field so the tests can use their own. */
    protected readonly registry: QaapAddProjectActionRegistry = qaapAddProjectActions;

    /** Whether this window is the one of an SSH server; a field so the tests can set it without a URL. */
    protected readonly remoteWindow: boolean = isQaapSshRemoteWindow();

    protected readonly toDispose = new DisposableCollection();
    protected registration: Disposable | undefined;

    onStart(): void {
        this.sync();
        this.toDispose.push(this.preferenceService.onPreferenceChanged(event => {
            if (event.preferenceName === QAAP_REMOTE_SSH_ENABLED_PREFERENCE) {
                this.sync();
            }
        }));
    }

    onStop(): void {
        this.toDispose.dispose();
        this.registration?.dispose();
        this.registration = undefined;
    }

    protected isEnabled(): boolean {
        return this.preferenceService.get<boolean>(QAAP_REMOTE_SSH_ENABLED_PREFERENCE, true) !== false;
    }

    protected sync(): void {
        if (this.remoteWindow) {
            // The window already is a server: it always offers "Open folder…", whatever the SSH preference says.
            this.registration ??= this.registry.register({
                id: QAAP_OPEN_SSH_FOLDER_ACTION_ID,
                label: nls.localize('qaap/remote/ssh/openFolder', 'Open folder…'),
                description: nls.localize('qaap/remote/ssh/openFolderDescription', 'Open a folder on the server'),
                iconClass: 'codicon-folder-opened',
                order: -10,
                run: async () => { await this.openFolderService.openFolder(); }
            });
        } else if (this.isEnabled()) {
            this.registration ??= this.registry.register({
                id: QAAP_OPEN_SSH_SERVER_ACTION_ID,
                label: nls.localize('qaap/remote/ssh/openServer', 'Open SSH server…'),
                description: nls.localize('qaap/remote/ssh/openServerDescription', 'Connect to a server over SSH'),
                iconClass: 'codicon-remote',
                run: () => this.picker.pick()
            });
        } else {
            this.registration?.dispose();
            this.registration = undefined;
        }
    }
}
