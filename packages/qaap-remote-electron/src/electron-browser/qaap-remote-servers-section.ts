// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CommandService, nls } from '@theia/core';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapWorkHubSidebarSection } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-sidebar-sections';
import { RemotePreferences } from '@theia/remote/lib/electron-common/remote-preferences';
import { RemoteSSHConnectionProvider } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { VariableResolverService } from '@theia/variable-resolver/lib/browser';
import { QAAP_REMOTE_SSH_ENABLED_PREFERENCE } from '../common/qaap-remote-ssh-preferences';
import { QaapSshConfigHost, qaapSshConfigHostDetail, qaapSshConfigHosts } from '../common/qaap-ssh-config-hosts';
import { QaapRemoteSSHContribution } from './qaap-remote-ssh-contribution';

export const QAAP_REMOTE_SERVERS_SECTION_ID = 'qaap.remote.servers';

/** What the section shows; `hidden` leaves the host empty. */
export type QaapRemoteServersState =
    | { readonly kind: 'hidden' }
    | { readonly kind: 'loading' }
    | { readonly kind: 'ready'; readonly hosts: readonly QaapSshConfigHost[] };

/**
 * "Servers" in the Work Hub sidebar of the desktop app: the hosts of `~/.ssh/config` with a Connect button that
 * opens the host in a new window (Theia Remote-SSH). Authentication is whatever OpenSSH would use: the user's
 * config, `ssh-agent` and their local keys.
 *
 * Shown only when `qaap.remote.ssh.enabled` is on. The list is read each time the section mounts and when the
 * user presses Refresh, so edits to `~/.ssh/config` show up without a restart.
 */
@injectable()
export class QaapRemoteServersSection implements QaapWorkHubSidebarSection {

    readonly id = QAAP_REMOTE_SERVERS_SECTION_ID;
    /** After the task list's own blocks. */
    readonly order = 100;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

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

    mount(host: HTMLElement): Disposable {
        const toDispose = new DisposableCollection();
        let state: QaapRemoteServersState = { kind: 'hidden' };
        let connecting: string | undefined;
        let generation = 0;
        let disposed = false;
        toDispose.push(Disposable.create(() => { disposed = true; }));

        const render = (): void => {
            host.replaceChildren(...this.renderState(state, connecting, {
                onConnect: entry => {
                    if (connecting) {
                        return;
                    }
                    connecting = entry.alias;
                    render();
                    void this.sshContribution.connectToConfigHostEntry(entry, true).finally(() => {
                        connecting = undefined;
                        if (!disposed) {
                            render();
                        }
                    });
                },
                onRefresh: () => { void load(); },
                onConnectToOther: () => { void this.commandService.executeCommand(QaapRemoteSSHContribution.CONNECT_COMMAND_ID); }
            }));
        };

        const load = async (): Promise<void> => {
            const current = ++generation;
            if (!this.isEnabled()) {
                state = { kind: 'hidden' };
                render();
                return;
            }
            state = { kind: 'loading' };
            render();
            let hosts: QaapSshConfigHost[] = [];
            try {
                const configFile = await this.variableResolver.resolve(this.remotePreferences['remote.ssh.configFile']);
                hosts = qaapSshConfigHosts(await this.sshConnectionProvider.getSSHConfig(configFile));
            } catch (error) {
                console.warn('Could not read the SSH config for the Servers section', error);
            }
            if (disposed || current !== generation) {
                return;
            }
            state = { kind: 'ready', hosts };
            render();
        };

        toDispose.push(this.preferenceService.onPreferenceChanged(event => {
            if (event.preferenceName === QAAP_REMOTE_SSH_ENABLED_PREFERENCE) {
                void load();
            }
        }));
        void load();
        return toDispose;
    }

    protected isEnabled(): boolean {
        return this.preferenceService.get<boolean>(QAAP_REMOTE_SSH_ENABLED_PREFERENCE, true) !== false;
    }

    /** The DOM of one state; a pure function of its arguments (no service access), so it can be tested on its own. */
    renderState(
        state: QaapRemoteServersState,
        connecting: string | undefined,
        handlers: { onConnect(host: QaapSshConfigHost): void; onRefresh(): void; onConnectToOther(): void }
    ): HTMLElement[] {
        if (state.kind === 'hidden') {
            return [];
        }
        const head = document.createElement('div');
        head.className = 'qaap-remote-servers-head';
        const label = document.createElement('span');
        label.className = 'theia-mobile-tasks-inbox-section-label qaap-remote-servers-label';
        label.textContent = nls.localize('qaap/remote/ssh/servers', 'Servers');
        head.append(label);
        if (state.kind === 'ready') {
            const refresh = document.createElement('button');
            refresh.type = 'button';
            refresh.className = 'qaap-remote-servers-icon-button codicon codicon-refresh';
            refresh.title = nls.localize('qaap/remote/ssh/refresh', 'Reload hosts from your SSH config');
            refresh.setAttribute('aria-label', refresh.title);
            refresh.addEventListener('click', handlers.onRefresh);
            head.append(refresh);
        }
        if (state.kind === 'loading') {
            const skeleton = document.createElement('div');
            skeleton.className = 'qaap-remote-servers-list';
            skeleton.setAttribute('aria-busy', 'true');
            for (let i = 0; i < 2; i++) {
                const row = document.createElement('div');
                row.className = 'q-skeleton q-skeleton-text qaap-remote-servers-skeleton';
                skeleton.append(row);
            }
            return [head, skeleton];
        }
        if (state.hosts.length === 0) {
            return [head, this.renderEmpty(handlers.onConnectToOther)];
        }
        const list = document.createElement('ul');
        list.className = 'qaap-remote-servers-list';
        for (const entry of state.hosts) {
            list.append(this.renderHost(entry, connecting, handlers.onConnect));
        }
        return [head, list];
    }

    protected renderHost(entry: QaapSshConfigHost, connecting: string | undefined, onConnect: (host: QaapSshConfigHost) => void): HTMLElement {
        const item = document.createElement('li');
        item.className = 'qaap-remote-servers-item';
        item.dataset.qaapRemoteHost = entry.alias;
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-remote qaap-remote-servers-icon';
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'qaap-remote-servers-text';
        const name = document.createElement('span');
        name.className = 'qaap-remote-servers-name';
        name.textContent = entry.alias;
        const detail = document.createElement('span');
        detail.className = 'qaap-remote-servers-detail';
        detail.textContent = qaapSshConfigHostDetail(entry);
        text.append(name, detail);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-remote-servers-connect';
        const busy = connecting === entry.alias;
        button.disabled = connecting !== undefined;
        button.textContent = busy
            ? nls.localize('qaap/remote/ssh/connecting', 'Connecting…')
            : nls.localize('qaap/remote/ssh/connect', 'Connect');
        button.title = nls.localize('qaap/remote/ssh/connectTitle', 'Open {0} in a new window', entry.alias);
        button.addEventListener('click', () => onConnect(entry));
        item.append(icon, text, button);
        return item;
    }

    protected renderEmpty(onConnectToOther: () => void): HTMLElement {
        const empty = document.createElement('div');
        empty.className = 'q-empty qaap-remote-servers-empty';
        const icon = document.createElement('span');
        icon.className = 'q-empty-icon codicon codicon-remote';
        icon.setAttribute('aria-hidden', 'true');
        const title = document.createElement('p');
        title.className = 'q-empty-title';
        title.textContent = nls.localize('qaap/remote/ssh/emptyTitle', 'No servers yet');
        const hint = document.createElement('p');
        hint.className = 'q-empty-hint';
        hint.textContent = nls.localize('qaap/remote/ssh/emptyHint', 'Hosts from your ~/.ssh/config appear here. You can also connect to any host by name.');
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'q-empty-action';
        action.textContent = nls.localize('qaap/remote/ssh/connectToHost', 'Connect to host…');
        action.addEventListener('click', onConnectToOther);
        empty.append(icon, title, hint, action);
        return empty;
    }
}
