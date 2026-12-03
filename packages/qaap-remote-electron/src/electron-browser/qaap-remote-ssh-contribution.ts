// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core';
import { injectable } from '@theia/core/shared/inversify';
import { RemoteSSHContribution } from '@theia/remote/lib/electron-browser/remote-ssh-contribution';
import { QaapSshConfigHost } from '../common/qaap-ssh-config-hosts';

/**
 * Theia's `SSH: Connect to Host…` always asks for the host. The Work Hub "Servers" section already knows which
 * host the user picked, so it connects to it directly, through the same `sendSSHConnect` / `openRemote` path as
 * the command (host-key check, setup and window handling included).
 */
@injectable()
export class QaapRemoteSSHContribution extends RemoteSSHContribution {

    /** The id of Theia's own `SSH: Connect to Host…` command, which the Servers section offers when no host is configured. */
    static readonly CONNECT_COMMAND_ID = 'remote.ssh.connect';

    /** Connects to a host of the SSH config and opens it in a new window; failures are reported as notifications. */
    async connectToConfigHostEntry(host: QaapSshConfigHost, newWindow: boolean = true): Promise<boolean> {
        let user = host.user;
        if (!user) {
            user = await this.quickInputService.input({
                title: nls.localize('qaap/remote/ssh/enterUser', 'Enter the SSH user name for {0}', host.alias),
                placeHolder: nls.localize('theia/remote/ssh/userPlaceHolder', 'E.g. hello')
            });
        }
        if (!user) {
            return false;
        }
        try {
            // The alias, not the HostName: Theia resolves HostName, Port and IdentityFile from the config itself.
            const remotePort = await this.sendSSHConnect(host.alias, user);
            this.openRemote(remotePort, newWindow);
            return true;
        } catch (err) {
            this.messageService.error(`${nls.localize('theia/remote/ssh/failure', 'Could not open SSH connection to remote.')} ${err?.message ?? String(err)}`);
            return false;
        }
    }
}
