// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { RemotePreferences } from '@theia/remote/lib/electron-common/remote-preferences';
import { RemoteSSHConnectionProvider } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { VariableResolverService } from '@theia/variable-resolver/lib/browser';
import { QaapSshConfigHost, qaapSshConfigHosts } from '../common/qaap-ssh-config-hosts';
import { QaapRemoteSshDialog } from './qaap-remote-ssh-dialog';
import { QaapRemoteSshDialogModel } from './qaap-remote-ssh-dialog-model';
import { QaapRemoteSshPromptService } from './qaap-remote-ssh-prompt-service';
import { QaapRemoteSSHContribution } from './qaap-remote-ssh-contribution';

/**
 * "Open SSH server…" of the project picker (desktop app): a centered dialog with the hosts of `~/.ssh/config`
 * (searchable, keyboard driven) and an "Other host" form. The connection runs inside the dialog: connecting, errors
 * with Retry, the host-key question (type `yes` or the fingerprint; a changed key is refused with nothing to accept)
 * and key passphrases. On success the server opens in a new window (Theia Remote-SSH: setup, window).
 * Authentication is whatever OpenSSH would use: the user's config, `ssh-agent` and local keys.
 *
 * The config is read each time the dialog opens, so edits to `~/.ssh/config` show up without a restart.
 */
@injectable()
export class QaapRemoteServerPicker {

    @inject(RemoteSSHConnectionProvider)
    protected readonly sshConnectionProvider: RemoteSSHConnectionProvider;

    @inject(RemotePreferences)
    protected readonly remotePreferences: RemotePreferences;

    @inject(VariableResolverService)
    protected readonly variableResolver: VariableResolverService;

    @inject(QaapRemoteSSHContribution)
    protected readonly sshContribution: QaapRemoteSSHContribution;

    @inject(QaapRemoteSshPromptService)
    protected readonly promptService: QaapRemoteSshPromptService;

    /** The dialog on screen, so a second request does not stack another one over it. */
    protected current: Promise<void> | undefined;

    /** Shows the dialog. Resolves when it is closed (the server opened in its window, or the user closed it). */
    pick(): Promise<void> {
        this.current ??= this.show().finally(() => { this.current = undefined; });
        return this.current;
    }

    protected async show(): Promise<void> {
        const model = new QaapRemoteSshDialogModel({
            hosts: await this.loadHosts(),
            connect: (host, user, shouldOpen) => this.sshContribution.connectToHost(host, user, shouldOpen),
            findConfigUser: host => this.sshContribution.findConfigUser(host)
        });
        // The backend's questions (host key, passphrase) reach the dialog while its connection runs, even if the user
        // closed the dialog meanwhile (they are then refused); afterwards the quick input takes them again.
        const attachment = this.promptService.attach(model);
        const dialog = new QaapRemoteSshDialog(model);
        try {
            await dialog.open();
        } finally {
            dialog.dispose();
            void model.whenIdle().then(() => {
                attachment.dispose();
                model.dispose();
            });
        }
    }

    protected async loadHosts(): Promise<QaapSshConfigHost[]> {
        try {
            const configFile = await this.variableResolver.resolve(this.remotePreferences['remote.ssh.configFile']);
            return qaapSshConfigHosts(await this.sshConnectionProvider.getSSHConfig(configFile));
        } catch (error) {
            // Without a readable config the user can still type a host ("Other host").
            console.warn('Could not read the SSH config for the SSH server dialog', error);
            return [];
        }
    }
}
