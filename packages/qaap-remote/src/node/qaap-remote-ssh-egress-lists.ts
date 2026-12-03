// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as net from 'node:net';

/** Files of the tenant's read-only proxy directory that belong to the SSH listener (next to `domains.txt`). */
export const QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE = 'ssh-hosts.txt';
export const QAAP_REMOTE_SSH_EGRESS_IPS_FILE = 'ssh-ips.txt';
export const QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE = 'ssh.htpasswd';

/** Always the first line of `ssh-hosts.txt`: `.invalid` is reserved (RFC 2606) and never resolves. */
export const QAAP_REMOTE_SSH_EGRESS_HOSTS_SENTINEL = '.invalid';
/**
 * Always the first line of `ssh-ips.txt`. A `dst` ACL file cannot hold a host name (Squid would resolve it while
 * parsing), so the sentinel is an address inside `192.0.0.0/24`, which `private_or_special_dst` denies anyway.
 */
export const QAAP_REMOTE_SSH_EGRESS_IPS_SENTINEL = '192.0.0.1';

export interface QaapRemoteSshEgressHost {
    readonly host: string;
}

/**
 * Renders the two Squid ACL files of a tenant's SSH listener from its registered servers. Pure.
 *
 * Both files always start with a sentinel so they are never empty (Squid rejects an empty ACL file). A line is only
 * written when it is a plain host name or a literal address: anything else (whitespace, `#`, a newline) would let a
 * value smuggle in another ACL entry, so it is refused loudly instead.
 */
@injectable()
export class QaapRemoteSshEgressLists {

    render(hosts: readonly QaapRemoteSshEgressHost[]): { readonly hosts: string; readonly ips: string } {
        const names = new Set<string>();
        const addresses = new Set<string>();
        for (const entry of hosts) {
            const host = typeof entry.host === 'string' ? entry.host.trim().toLowerCase() : '';
            if (!/^[a-z0-9][a-z0-9.:-]{0,252}$/.test(host)) {
                throw new Error('A server host is not safe to write into the proxy list.');
            }
            if (net.isIP(host) !== 0) {
                addresses.add(host);
            } else if (/^[a-z0-9.-]+$/.test(host) && !host.startsWith('.')) {
                names.add(host);
            } else {
                throw new Error('A server host is not safe to write into the proxy list.');
            }
        }
        return {
            hosts: `${[QAAP_REMOTE_SSH_EGRESS_HOSTS_SENTINEL, ...[...names].sort()].join('\n')}\n`,
            ips: `${[QAAP_REMOTE_SSH_EGRESS_IPS_SENTINEL, ...[...addresses].sort()].join('\n')}\n`,
        };
    }
}
