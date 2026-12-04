// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { SSHConfig as SshConfigLines } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';

/** A concrete (non-wildcard) `Host` entry of an SSH config file. */
export interface QaapSshConfigHost {
    /** The alias after `Host`, which is what `ssh <alias>` and Theia's SSH connect accept. */
    readonly alias: string;
    /** `HostName`, when it differs from the alias. */
    readonly hostName?: string;
    readonly user?: string;
    readonly port?: string;
}

const WILDCARD = /[*?%!]/;

/**
 * Hosts of a parsed `~/.ssh/config` that can be connected to by name. `Host *`, patterns (`*.example.com`, `!x`)
 * and `%`-tokens are skipped, as are entries without a section body. `Host a b` yields both aliases.
 */
export function qaapSshConfigHosts(config: SshConfigLines): QaapSshConfigHost[] {
    const hosts: QaapSshConfigHost[] = [];
    const seen = new Set<string>();
    for (const line of config) {
        if (!('config' in line) || !Array.isArray(line.config)) {
            continue;
        }
        if (typeof line.param !== 'string' || line.param.toLowerCase() !== 'host') {
            continue;
        }
        const aliases = (Array.isArray(line.value) ? line.value : [line.value])
            .map(alias => (typeof alias === 'string' ? alias : (alias as { val?: string }).val ?? ''))
            .filter(alias => alias.length > 0 && !WILDCARD.test(alias));
        const directives = new Map<string, string>();
        for (const entry of line.config) {
            if ('param' in entry && typeof entry.param === 'string' && typeof entry.value === 'string' && !directives.has(entry.param.toLowerCase())) {
                directives.set(entry.param.toLowerCase(), entry.value);
            }
        }
        for (const alias of aliases) {
            if (seen.has(alias)) {
                continue;
            }
            seen.add(alias);
            const hostName = directives.get('hostname');
            hosts.push({
                alias,
                hostName: hostName && hostName !== alias ? hostName : undefined,
                user: directives.get('user'),
                port: directives.get('port')
            });
        }
    }
    return hosts;
}

/** `user@host:port` as shown under the alias. */
export function qaapSshConfigHostDetail(host: QaapSshConfigHost): string {
    const target = host.hostName ?? host.alias;
    const port = host.port && host.port !== '22' ? `:${host.port}` : '';
    return `${host.user ? `${host.user}@` : ''}${target}${port}`;
}
