// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { KeyStoreService } from '@theia/core/lib/common/key-store';
import { QaapUserMcpOAuthTable, QaapUserMcpRegistry, QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

/**
 * `KeyStoreService` for the upstream MCP OAuth provider, persisted in the registry's `user_mcp_oauth`
 * table instead of the container's in-memory fallback (which is lost on every restart).
 *
 * The upstream provider names every account `<enc(serverName)>:<enc(scope)>:<key>`. The gateway names
 * each MCP server after its registry id, so the first segment is the server id: it selects the row's
 * server and the foreign key removes the credentials with the server. Each value is sealed with AAD
 * `mcp:<login>:<serverId>:<storeKey>` where `storeKey` is `enc(service):enc(account)`, so a value cannot
 * be replayed under another user, server, service or account.
 *
 * One instance serves one owner; it never reads or lists another owner's rows.
 *
 * An instance can be {@link revoke revoked}: from then on it neither reads nor writes. The gateway gives each live
 * connection its own instance and revokes it before closing the connection, so a token request that was already
 * in flight when the user signed out cannot write its answer back afterwards.
 */
export class QaapUserMcpKeyStore implements KeyStoreService {

    protected readonly owner: string;
    protected readonly table: QaapUserMcpOAuthTable;
    protected revoked = false;

    constructor(registry: QaapUserMcpRegistry, ownerLogin: string) {
        this.owner = QaapUserMcpRegistry.normalizeOwner(ownerLogin);
        this.table = registry.oauthTable();
    }

    /** Irreversible: every later call is a no-op that finds nothing. */
    revoke(): void {
        this.revoked = true;
    }

    async setPassword(service: string, account: string, password: string): Promise<void> {
        if (this.revoked) {
            return;
        }
        this.table.put(this.owner, this.serverId(account), this.storeKey(service, account), password);
    }

    async getPassword(service: string, account: string): Promise<string | undefined> {
        return this.revoked ? undefined : this.table.get(this.owner, this.serverId(account), this.storeKey(service, account));
    }

    async deletePassword(service: string, account: string): Promise<boolean> {
        return this.revoked ? false : this.table.delete(this.owner, this.serverId(account), this.storeKey(service, account));
    }

    async findPassword(service: string): Promise<string | undefined> {
        return (await this.findCredentials(service))[0]?.password;
    }

    async findCredentials(service: string): Promise<Array<{ account: string; password: string }>> {
        const credentials: Array<{ account: string; password: string }> = [];
        if (this.revoked) {
            return credentials;
        }
        for (const { serverId, storeKey } of this.table.keys(this.owner)) {
            const entry = this.parseStoreKey(storeKey);
            if (entry?.service !== service) {
                continue;
            }
            const password = this.table.get(this.owner, serverId, storeKey);
            if (password !== undefined) {
                credentials.push({ account: entry.account, password });
            }
        }
        return credentials;
    }

    async keys(service: string): Promise<string[]> {
        const accounts: string[] = [];
        if (this.revoked) {
            return accounts;
        }
        for (const { storeKey } of this.table.keys(this.owner)) {
            const entry = this.parseStoreKey(storeKey);
            if (entry?.service === service) {
                accounts.push(entry.account);
            }
        }
        return accounts;
    }

    protected storeKey(service: string, account: string): string {
        return `${encodeURIComponent(service)}:${encodeURIComponent(account)}`;
    }

    protected parseStoreKey(storeKey: string): { service: string; account: string } | undefined {
        const parts = storeKey.split(':');
        if (parts.length !== 2) {
            return undefined;
        }
        try {
            return { service: decodeURIComponent(parts[0]), account: decodeURIComponent(parts[1]) };
        } catch {
            return undefined;
        }
    }

    /** The registry id of the server an account belongs to: the decoded first `:`-separated segment. */
    protected serverId(account: string): string {
        const first = account.split(':', 1)[0];
        let id: string;
        try {
            id = decodeURIComponent(first);
        } catch {
            id = '';
        }
        if (!id) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The OAuth account does not name a user MCP server');
        }
        return id;
    }
}
