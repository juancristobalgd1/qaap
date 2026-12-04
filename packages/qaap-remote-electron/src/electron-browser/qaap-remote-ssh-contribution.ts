// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { WindowReloadOptions } from '@theia/core/lib/browser/window/window-service';
import { RemoteSSHContribution } from '@theia/remote/lib/electron-browser/remote-ssh-contribution';
import { RemoteStatusService } from '@theia/remote/lib/electron-common/remote-status-service';
import { QAAP_REMOTE_TOKEN_QUERY_PARAMETER, QaapRemoteConnectionTokenService } from '../common/qaap-remote-connection-token-protocol';

/**
 * Theia's `SSH: Connect to Host…` always asks for the host in a quick input at the top of the window. The "Open SSH
 * server" dialog collects host and user itself, so it connects through the same `sendSSHConnect` / `openRemote`
 * path as the command (host-key check, setup and window handling included) without any of its prompts.
 */
@injectable()
export class QaapRemoteSSHContribution extends RemoteSSHContribution {

    @inject(QaapRemoteConnectionTokenService)
    protected readonly connectionTokens: QaapRemoteConnectionTokenService;

    @inject(RemoteStatusService)
    protected readonly remoteStatusService: RemoteStatusService;

    /** The token of each connection this window opened, by tunnel port, until its window is opened. */
    protected readonly pendingTokens = new Map<string, string>();

    /**
     * Connects to `host` (`name` or `name:port`; a `~/.ssh/config` alias is resolved by the backend, which takes
     * HostName, Port and IdentityFile from the config) as `user`, and opens the server in a window unless
     * `shouldOpen` says the user no longer wants it. Rejects with the reason when the connection fails.
     */
    async connectToHost(host: string, user: string, shouldOpen: () => boolean = () => true, newWindow: boolean = true): Promise<void> {
        const remotePort = await this.sendSSHConnect(host, user);
        if (shouldOpen()) {
            this.openRemote(remotePort, newWindow);
        } else {
            this.pendingTokens.delete(remotePort);
            // Cancelled while the setup ran: no window will ever use this connection, so it is closed now (remote backend,
            // tunnel and local proxy) instead of living until the desktop exits.
            this.remoteStatusService.connectionClosed(Number(remotePort)).catch(error =>
                console.warn('[qaap-remote] could not close the cancelled SSH connection:', error));
        }
    }

    /** Connects as Theia does, and takes the connection token from the local backend for the window that is about to open. */
    override async sendSSHConnect(host: string, user: string): Promise<string> {
        const port = await super.sendSSHConnect(host, user);
        const token = await this.connectionTokens.getToken(port);
        if (!token) {
            // A window opened without it would only be refused (401) by the backend on the server.
            throw new Error('The desktop has no connection token for this SSH server.');
        }
        this.pendingTokens.set(port, token);
        return port;
    }

    /**
     * Opens the server in a NEW window, with the connection token in its address: the backend on the server hands the
     * window its cookie on that first request and redirects to the address without the token. Theia's alternative, reloading
     * this window onto the server, would keep this window's local page, which never makes that first request and so would
     * never get the cookie.
     */
    protected override openRemote(port: string, _newWindow: boolean, workspace?: string): void {
        const searchParams = new URLSearchParams(location.search);
        const localPort = searchParams.get('localPort') || searchParams.get('port');
        const options: WindowReloadOptions = {
            search: { port }
        };
        if (localPort) {
            options.search!.localPort = localPort;
        }
        const token = this.pendingTokens.get(port);
        this.pendingTokens.delete(port);
        if (token) {
            options.search![QAAP_REMOTE_TOKEN_QUERY_PARAMETER] = token;
        }
        if (workspace) {
            options.hash = workspace;
        }
        this.windowService.openNewDefaultWindow(options);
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
