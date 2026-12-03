// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CommandService, MessageService, nls, QuickInputService, QuickPickItem, QuickPickSeparator } from '@theia/core';
import { inject, injectable } from '@theia/core/shared/inversify';
import { RemotePreferences } from '@theia/remote/lib/electron-common/remote-preferences';
import { RemoteSSHConnectionProvider } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { VariableResolverService } from '@theia/variable-resolver/lib/browser';
import { QaapSshConfigHost, qaapSshConfigHostDetail, qaapSshConfigHosts } from '../common/qaap-ssh-config-hosts';
import { QaapRemoteSSHContribution } from './qaap-remote-ssh-contribution';

/** A row of the server picker: a host of the SSH config, or the "Other host…" escape. */
export interface QaapRemoteServerPick extends QuickPickItem {
    readonly host?: QaapSshConfigHost;
    readonly other?: true;
}

/**
 * "Open SSH server…" of the project picker (desktop app): a QuickPick with the hosts of `~/.ssh/config`
 * (alias and `user@hostname`) and a final "Other host…" that runs Theia's own `SSH: Connect to Host…`.
 * Choosing a host opens it in a new window (Theia Remote-SSH: host-key check, setup, window). Authentication is
 * whatever OpenSSH would use: the user's config, `ssh-agent` and local keys.
 *
 * The config is read each time the picker opens, so edits to `~/.ssh/config` show up without a restart.
 */
@injectable()
export class QaapRemoteServerPicker {

    @inject(QuickInputService)
    protected readonly quickInputService: QuickInputService;

    @inject(RemoteSSHConnectionProvider)
    protected readonly sshConnectionProvider: RemoteSSHConnectionProvider;

    @inject(RemotePreferences)
    protected readonly remotePreferences: RemotePreferences;

    @inject(VariableResolverService)
    protected readonly variableResolver: VariableResolverService;

    @inject(QaapRemoteSSHContribution)
    protected readonly sshContribution: QaapRemoteSSHContribution;

    @inject(CommandService)
    protected readonly commandService: CommandService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    /** Shows the picker and connects to what the user chooses. Resolves when the connection attempt is over. */
    async pick(): Promise<void> {
        const hosts = await this.loadHosts();
        const selection = await this.quickInputService.showQuickPick<QaapRemoteServerPick>(this.createItems(hosts), {
            title: nls.localize('qaap/remote/ssh/pickerTitle', 'Open SSH server'),
            placeholder: nls.localize('qaap/remote/ssh/pickerPlaceholder', 'Select a host from your SSH config'),
            matchOnDescription: true,
            ignoreFocusOut: true
        });
        if (!selection) {
            return;
        }
        if (selection.host) {
            await this.connect(selection.host);
        } else if (selection.other) {
            await this.commandService.executeCommand(QaapRemoteSSHContribution.CONNECT_COMMAND_ID);
        }
    }

    protected createItems(hosts: readonly QaapSshConfigHost[]): Array<QaapRemoteServerPick | QuickPickSeparator> {
        const items: Array<QaapRemoteServerPick | QuickPickSeparator> = hosts.map(host => ({
            label: host.alias,
            description: qaapSshConfigHostDetail(host),
            iconClasses: ['codicon', 'codicon-remote'],
            host
        }));
        if (items.length > 0) {
            items.push({ type: 'separator' });
        }
        items.push({
            label: nls.localize('qaap/remote/ssh/otherHost', 'Other host…'),
            description: nls.localize('qaap/remote/ssh/otherHostDescription', 'Enter a host name'),
            iconClasses: ['codicon', 'codicon-add'],
            alwaysShow: true,
            other: true
        });
        return items;
    }

    protected async loadHosts(): Promise<QaapSshConfigHost[]> {
        try {
            const configFile = await this.variableResolver.resolve(this.remotePreferences['remote.ssh.configFile']);
            return qaapSshConfigHosts(await this.sshConnectionProvider.getSSHConfig(configFile));
        } catch (error) {
            // Without a readable config the user can still type a host ("Other host…").
            console.warn('Could not read the SSH config for the SSH server picker', error);
            return [];
        }
    }

    /** Opens the host in a new window, with a progress entry while it connects; failures are notifications. */
    protected async connect(host: QaapSshConfigHost): Promise<void> {
        const progress = await this.messageService.showProgress({
            text: nls.localize('qaap/remote/ssh/connectingTo', 'Connecting to {0}…', host.alias)
        });
        try {
            await this.sshContribution.connectToConfigHostEntry(host, true);
        } finally {
            progress.cancel();
        }
    }
}
