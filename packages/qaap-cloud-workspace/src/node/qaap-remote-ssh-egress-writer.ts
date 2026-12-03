// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE,
    QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE,
    QAAP_REMOTE_SSH_EGRESS_IPS_FILE,
    QaapRemoteSshEgressLists,
} from '@theia/qaap-remote/lib/node/qaap-remote-ssh-egress-lists';
import { QaapRemoteSshProxyCredential } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-proxy-credential';
import type { QaapRemoteSshEgress } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-seams';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';

/**
 * Puts a tenant's registered SSH servers into the lists of its Squid proxy (`ssh-hosts.txt`, `ssh-ips.txt`) and its
 * proxy-auth credential into `ssh.htpasswd`, then signals the proxy.
 *
 * Only the control plane runs this, and the files live in the per-tenant directory that the proxy mounts read-only and
 * no tenant-writable tree contains (see {@link QaapTenantEgressAllowlist}). Every file is written atomically (temporary
 * file, `fsync`, rename). The lists come first and the credential last, so a failure half-way never leaves a credential
 * that opens a list the owner did not ask for.
 *
 * With `hosts` empty the lists hold only their sentinels: the proxy allows no SSH server at all.
 */
@injectable()
export class QaapRemoteSshEgressWriter implements QaapRemoteSshEgress {

    @inject(QaapTenantEgressAllowlist)
    protected readonly allowlist: QaapTenantEgressAllowlist;

    @inject(QaapRemoteSshEgressLists)
    protected readonly lists: QaapRemoteSshEgressLists;

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    async apply(owner: string, hosts: readonly { readonly host: string }[]): Promise<{ readonly reloaded: boolean }> {
        const rendered = this.lists.render(hosts);
        const credential = QaapRemoteSshProxyCredential.derive(this.docker.getTenantBackendAssertionSecret(owner));
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE, rendered.hosts);
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_IPS_FILE, rendered.ips);
        await this.allowlist.writeProxyFile(owner, QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE, `${QaapRemoteSshProxyCredential.htpasswdLine(credential)}\n`);
        try {
            return { reloaded: await this.docker.reloadTenantEgressProxy(owner) };
        } catch {
            // The files are current: a proxy that missed the signal reads them at its next (re)start.
            return { reloaded: false };
        }
    }
}
