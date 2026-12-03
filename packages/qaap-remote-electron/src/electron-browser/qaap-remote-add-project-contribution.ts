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
import { QAAP_REMOTE_SSH_ENABLED_PREFERENCE } from '../common/qaap-remote-ssh-preferences';
import { QaapRemoteServerPicker } from './qaap-remote-server-picker';

export const QAAP_OPEN_SSH_SERVER_ACTION_ID = 'qaap.remote.ssh.openServer';

/**
 * Adds "Open SSH server…" to the project picker's "Add" section (the Work Hub and composer menus render whatever
 * is registered in `qaap-shared-core`). It is registered only while `qaap.remote.ssh.enabled` is on.
 */
@injectable()
export class QaapRemoteAddProjectContribution implements FrontendApplicationContribution {

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    @inject(QaapRemoteServerPicker)
    protected readonly picker: QaapRemoteServerPicker;

    /** The registry the menus read; a field so the tests can use their own. */
    protected readonly registry: QaapAddProjectActionRegistry = qaapAddProjectActions;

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
        if (this.isEnabled()) {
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
