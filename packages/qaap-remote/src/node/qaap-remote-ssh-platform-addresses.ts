// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import * as dns from 'node:dns';
import * as net from 'node:net';
import { domainToASCII } from 'node:url';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapRemoteSshFlag } from '../common/qaap-remote-ssh-protocol';

/** Operator list of addresses a server may never be registered at: IPs and CIDRs, comma-separated (`203.0.113.0/24,2001:db8::/32`). */
export const QAAP_REMOTE_SSH_BLOCKED_ADDRESSES_ENV = 'QAAP_REMOTE_SSH_BLOCKED_ADDRESSES';

/** Extra host names of the platform (comma-separated), as `deploy/caddy/Caddyfile` documents. */
export const QAAP_PUBLIC_ALIAS_HOSTS_ENV = 'QAAP_PUBLIC_ALIAS_HOSTS';

/** `platform`: the address of one of the platform's own host names. `configured`: on `QAAP_REMOTE_SSH_BLOCKED_ADDRESSES`. */
export type QaapRemoteSshBlockedAddressReason = 'platform' | 'configured';

/** How long a resolution is trusted before the next check starts a refresh in the background. */
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
/** After a failed refresh the next attempt waits this long, so a broken resolver is not hammered. */
const RETRY_INTERVAL_MS = 60 * 1000;
const LOOKUP_TIMEOUT_MS = 5000;

/**
 * Addresses of the platform itself, which no user server may sit at: the operator's block list plus whatever
 * `QAAP_PUBLIC_HOST` (and its `staging.` sibling and `QAAP_PUBLIC_ALIAS_HOSTS`) resolve to.
 *
 * Without this, registering the literal IP behind `QAAP_PUBLIC_HOST` (a host name such as `<ip>.sslip.io` is refused by
 * name, its address was not) would let a user aim the connection manager at the control plane's own public address.
 *
 * - {@link check} is synchronous and is what the host validator calls for IP literals. F2b calls it again on the address
 *   a user's host name resolved to, right before connecting (DNS rebinding), next to the address classifier.
 * - Names are resolved at startup (control plane only, never a tenant backend, never with the feature off) and again in
 *   the background once a result is older than 10 minutes. A failed lookup keeps the previous addresses of that name.
 *   Until the first lookup finishes only the block list and the literal spellings of `QAAP_PUBLIC_HOST` apply.
 */
@injectable()
export class QaapRemoteSshPlatformAddresses implements BackendApplicationContribution {

    protected readonly addressesChanged = new Emitter<void>();
    protected readonly resolved = new Map<string, readonly string[]>();
    protected lastAttempt = 0;
    protected lastSuccess = 0;
    protected inFlight: Promise<void> | undefined;
    protected configuredRaw: string | undefined;
    protected configuredList: net.BlockList | undefined;

    onStart(): void {
        if (QaapRemoteSshFlag.isEnabled() && !isQaapTenantBackendMode()) {
            void this.refresh();
        }
    }

    /** Why `address` (a canonical IP literal) is off limits, or `undefined`. May start a background refresh. */
    check(address: string): QaapRemoteSshBlockedAddressReason | undefined {
        const family = net.isIP(address);
        if (!family) {
            return undefined;
        }
        const type = family === 6 ? 'ipv6' : 'ipv4';
        if (this.configured().check(address, type)) {
            return 'configured';
        }
        this.refreshWhenStale();
        for (const addresses of this.resolved.values()) {
            if (addresses.some(known => known === address)) {
                return 'platform';
            }
        }
        for (const name of this.hostNames()) {
            // The platform may itself be addressed by an IP literal in `QAAP_PUBLIC_HOST`.
            if (net.isIP(name) === family && name === address) {
                return 'platform';
            }
        }
        return undefined;
    }

    isBlocked(address: string): boolean {
        return this.check(address) !== undefined;
    }

    /**
     * Fires after a refresh that changed {@link proxyAddresses}. The tenant proxies enforce the same list (the
     * `platform_dst` ACL of `deploy/qaap-tenant-egress/squid.conf`), so whoever writes their files listens to this.
     */
    get onDidChangeAddresses(): Event<void> {
        return this.addressesChanged.event;
    }

    /**
     * What the tenant proxies must refuse as a destination, as single literal addresses (what `ssh-platform-ips.txt` can
     * hold): every address the platform's names resolved to, the platform's own IP literals and the single addresses
     * (and `/32`, `/128` entries) of the operator block list. Sorted and de-duplicated.
     *
     * `skipped` are the block-list entries that are a wider CIDR: a proxy file holds literals only, so those are still
     * enforced by the control plane ({@link check}) and not by Squid. Callers should say so loudly.
     *
     * After the first resolution has not finished yet this only has the literals; {@link whenResolved} waits for it.
     */
    proxyAddresses(): { readonly addresses: readonly string[]; readonly skipped: readonly string[] } {
        const addresses = new Set<string>();
        const add = (address: string): void => {
            if (net.isIP(address)) {
                addresses.add(address.toLowerCase());
            }
        };
        for (const known of this.resolved.values()) {
            known.forEach(add);
        }
        this.hostNames().filter(name => net.isIP(name)).forEach(add);
        const skipped: string[] = [];
        for (const entry of (process.env[QAAP_REMOTE_SSH_BLOCKED_ADDRESSES_ENV] ?? '').split(',').map(part => part.trim()).filter(Boolean)) {
            const [base, prefixText, ...rest] = entry.split('/');
            const family = net.isIP(base);
            if (!family || rest.length > 0) {
                continue;
            }
            if (prefixText === undefined || prefixText === (family === 6 ? '128' : '32')) {
                add(base);
            } else if (/^\d{1,3}$/.test(prefixText) && Number(prefixText) <= (family === 6 ? 128 : 32)) {
                skipped.push(entry);
            }
        }
        return { addresses: [...addresses].sort(), skipped };
    }

    /**
     * Resolves once the platform names have been looked up at least once: a refresh already running is awaited and one is
     * started when none ever ran. A lookup that failed is not retried here (it keeps the previous addresses), so a broken
     * resolver never delays every sync by its timeout. Never rejects.
     */
    async whenResolved(): Promise<void> {
        if (!QaapRemoteSshFlag.isEnabled() || isQaapTenantBackendMode()) {
            return;
        }
        if (this.inFlight || this.lastAttempt === 0) {
            await this.refresh();
        }
    }

    /** Bare names (or IP literals) of the platform: `QAAP_PUBLIC_HOST`, `staging.<it>` and `QAAP_PUBLIC_ALIAS_HOSTS`. */
    hostNames(): string[] {
        const names = new Set<string>();
        const primary = this.bareHost(process.env.QAAP_PUBLIC_HOST);
        if (primary) {
            names.add(primary);
            if (!net.isIP(primary)) {
                names.add(`staging.${primary}`);
            }
        }
        for (const alias of (process.env[QAAP_PUBLIC_ALIAS_HOSTS_ENV] ?? '').split(',')) {
            const name = this.bareHost(alias);
            if (name) {
                names.add(name);
            }
        }
        return [...names];
    }

    /** Resolves the platform names now. Never throws; a name that fails to resolve keeps its previous addresses. */
    refresh(): Promise<void> {
        this.inFlight ??= this.resolveAll().finally(() => {
            this.inFlight = undefined;
        });
        return this.inFlight;
    }

    protected refreshWhenStale(): void {
        if (this.inFlight || !QaapRemoteSshFlag.isEnabled() || isQaapTenantBackendMode()) {
            return;
        }
        const now = Date.now();
        if (now - this.lastSuccess > REFRESH_INTERVAL_MS && now - this.lastAttempt > RETRY_INTERVAL_MS) {
            void this.refresh();
        }
    }

    protected async resolveAll(): Promise<void> {
        this.lastAttempt = Date.now();
        const names = this.hostNames().filter(name => !net.isIP(name));
        let failed = false;
        const current = new Set(names);
        for (const known of [...this.resolved.keys()]) {
            if (!current.has(known)) {
                this.resolved.delete(known);
            }
        }
        const before = this.proxyAddresses().addresses.join(',');
        await Promise.all(names.map(async name => {
            try {
                const addresses = await this.lookup(name);
                this.resolved.set(name, addresses);
            } catch {
                failed = true;
            }
        }));
        if (!failed) {
            this.lastSuccess = Date.now();
        }
        if (this.proxyAddresses().addresses.join(',') !== before) {
            this.addressesChanged.fire();
        }
    }

    /** All A/AAAA addresses of `name`. Replaced by tests. */
    protected async lookup(name: string): Promise<string[]> {
        const result = await Promise.race([
            dns.promises.lookup(name, { all: true }),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('lookup timed out')), LOOKUP_TIMEOUT_MS).unref()),
        ]);
        return result.map(entry => entry.address);
    }

    /** Block list parsed from the environment; entries that are not an IP or CIDR are ignored. Re-parsed when the variable changes. */
    protected configured(): net.BlockList {
        const raw = process.env[QAAP_REMOTE_SSH_BLOCKED_ADDRESSES_ENV] ?? '';
        if (this.configuredList && raw === this.configuredRaw) {
            return this.configuredList;
        }
        const list = new net.BlockList();
        for (const entry of raw.split(',').map(part => part.trim()).filter(Boolean)) {
            const [base, prefixText, ...rest] = entry.split('/');
            const family = net.isIP(base);
            if (!family || rest.length > 0) {
                continue;
            }
            const type = family === 6 ? 'ipv6' : 'ipv4';
            if (prefixText === undefined) {
                list.addAddress(base, type);
                continue;
            }
            const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : NaN;
            if (prefix >= 0 && prefix <= (family === 6 ? 128 : 32)) {
                list.addSubnet(base, prefix, type);
            }
        }
        this.configuredRaw = raw;
        this.configuredList = list;
        return list;
    }

    /** A host name or address out of a value that may carry a scheme, a port or a path. */
    protected bareHost(raw: string | undefined): string | undefined {
        const trimmed = raw?.trim();
        if (!trimmed) {
            return undefined;
        }
        const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
        const hostPart = withoutScheme.split(/[/?#]/, 1)[0].replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
        if (net.isIP(hostPart)) {
            return hostPart.toLowerCase();
        }
        return domainToASCII(hostPart.replace(/\.$/, '')).toLowerCase() || undefined;
    }
}
