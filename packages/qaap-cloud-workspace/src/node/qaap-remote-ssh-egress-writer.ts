// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import {
    QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE,
    QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE,
    QAAP_REMOTE_SSH_EGRESS_IPS_FILE,
    QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_FILE,
    QaapRemoteSshEgressLists,
} from '@theia/qaap-remote/lib/node/qaap-remote-ssh-egress-lists';
import { QaapRemoteSshPlatformAddresses } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-platform-addresses';
import { QaapRemoteSshProxyCredential } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-proxy-credential';
import type { QaapRemoteSshEgress } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-seams';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';

/**
 * Puts a tenant's registered SSH servers into the lists of its Squid proxy (`ssh-hosts.txt`, `ssh-ips.txt`), the platform's
 * own addresses into `ssh-platform-ips.txt` and its proxy-auth credential into `ssh.htpasswd`, then signals the proxy.
 *
 * Only the control plane runs this, and the files live in the per-tenant directory that the proxy mounts read-only and
 * no tenant-writable tree contains (see {@link QaapTenantEgressAllowlist}). Every file is written atomically (temporary
 * file, `fsync`, rename). The order is: platform addresses first (a server must never be allowed before the proxy refuses
 * the platform), then the lists, the credential last, so a failure half-way never leaves a credential that opens a list
 * the owner did not ask for. Everything is rendered, and so validated, before the first file is touched.
 *
 * With `hosts` empty the lists hold only their sentinels: the proxy allows no SSH server at all.
 *
 * The platform file is also rewritten (and the proxy signalled) for every tenant seen by {@link apply} whenever a
 * refresh of the platform's DNS names changes their addresses, so a moved VPS address reaches the running proxies.
 */
@injectable()
export class QaapRemoteSshEgressWriter implements QaapRemoteSshEgress {

    @inject(QaapTenantEgressAllowlist)
    protected readonly allowlist: QaapTenantEgressAllowlist;

    @inject(QaapRemoteSshEgressLists)
    protected readonly lists: QaapRemoteSshEgressLists;

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    /** Absent where `qaap-remote` has no platform names to know (then only the block list is missing: the file keeps its sentinel). */
    @inject(QaapRemoteSshPlatformAddresses) @optional()
    protected readonly platformAddresses: QaapRemoteSshPlatformAddresses | undefined;

    /** Tenants whose proxy files this process wrote, for the platform-address refresh. */
    protected readonly tenants = new Map<string, string>();
    protected skippedWarning = '';

    @postConstruct()
    protected init(): void {
        this.platformAddresses?.onDidChangeAddresses(() => void this.refreshPlatformFiles());
    }

    async apply(owner: string, hosts: readonly { readonly host: string }[]): Promise<{ readonly reloaded: boolean }> {
        const rendered = this.lists.render(hosts);
        const platform = this.lists.renderPlatformAddresses(await this.platformList());
        const credential = QaapRemoteSshProxyCredential.derive(this.docker.getTenantBackendAssertionSecret(owner));
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_FILE, platform);
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE, rendered.hosts);
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_IPS_FILE, rendered.ips);
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE, `${QaapRemoteSshProxyCredential.htpasswdLine(credential)}\n`);
        this.tenants.set(owner.toLowerCase(), owner);
        return this.signal(owner);
    }

    /** The platform's addresses for the proxy files. Waits for the first DNS resolution so a first sync never writes a half list. */
    protected async platformList(): Promise<readonly string[]> {
        if (!this.platformAddresses) {
            return [];
        }
        await this.platformAddresses.whenResolved();
        const { addresses, skipped } = this.platformAddresses.proxyAddresses();
        const warning = skipped.join(',');
        if (warning !== this.skippedWarning) {
            this.skippedWarning = warning;
            if (skipped.length > 0) {
                console.warn(`[qaap-remote-ssh] QAAP_REMOTE_SSH_BLOCKED_ADDRESSES has ranges the tenant proxy cannot enforce (it holds single addresses only): ${warning}. `
                    + 'The control plane still refuses them at registration and before connecting; list the single addresses to have Squid refuse them too.');
            }
        }
        return addresses;
    }

    protected async refreshPlatformFiles(): Promise<void> {
        let platform: string;
        try {
            platform = this.lists.renderPlatformAddresses(await this.platformList());
        } catch (error) {
            console.warn(`[qaap-remote-ssh] could not render the platform address list: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        for (const owner of this.tenants.values()) {
            try {
                await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_FILE, platform);
                await this.signal(owner);
            } catch (error) {
                console.warn(`[qaap-remote-ssh] could not refresh the platform addresses of a tenant proxy: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    protected async signal(owner: string): Promise<{ readonly reloaded: boolean }> {
        try {
            return { reloaded: await this.docker.reloadTenantEgressProxy(owner) };
        } catch {
            // The files are current: a proxy that missed the signal reads them at its next (re)start.
            return { reloaded: false };
        }
    }
}
