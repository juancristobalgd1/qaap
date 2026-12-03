// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { RemoteSSHContribution } from '@theia/remote/lib/electron-browser/remote-ssh-contribution';

/**
 * Theia's `SSH: Connect to Host…` always asks for the host in a quick input at the top of the window. The "Open SSH
 * server" dialog collects host and user itself, so it connects through the same `sendSSHConnect` / `openRemote`
 * path as the command (host-key check, setup and window handling included) without any of its prompts.
 */
@injectable()
export class QaapRemoteSSHContribution extends RemoteSSHContribution {

    /**
     * Connects to `host` (`name` or `name:port`; a `~/.ssh/config` alias is resolved by the backend, which takes
     * HostName, Port and IdentityFile from the config) as `user`, and opens the server in a window unless
     * `shouldOpen` says the user no longer wants it. Rejects with the reason when the connection fails.
     */
    async connectToHost(host: string, user: string, shouldOpen: () => boolean = () => true, newWindow: boolean = true): Promise<void> {
        const remotePort = await this.sendSSHConnect(host, user);
        if (shouldOpen()) {
            this.openRemote(remotePort, newWindow);
        }
    }

    /** The user the SSH config gives for `host`, if any (the form does not ask for what the config already knows). */
    async findConfigUser(host: string): Promise<string | undefined> {
        try {
            const record = await this.sshConnectionProvider.matchSSHConfigHost(host, undefined, await this.getConfigFilePath());
            const user = record?.user;
            return typeof user === 'string' && user ? user : undefined;
        } catch (error) {
            console.warn('Could not read the SSH config for the user of a host', error);
            return undefined;
        }
    }
}
