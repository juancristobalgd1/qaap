// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { domainToASCII } from 'node:url';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshPlatformAddresses } from './qaap-remote-ssh-platform-addresses';

/** Hosts under the product's own domain are never reachable from a user's server list, even by exact name. */
const QAAP_PRODUCT_DOMAIN = 'qaaq.dev';
const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
/** Suffixes that name machines on a private network, or names that are reserved and never public. */
const INTERNAL_SUFFIXES = [
    '.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.localdomain', '.invalid',
    '.test', '.example', '.arpa',
];
/**
 * Wildcard DNS services that turn an address into a name (`10.0.0.1.nip.io`): a way to type a private address
 * as a "public host name". The egress proxy would stop it after resolving; this refuses it up front. Use the
 * literal address of a public server instead.
 */
const WILDCARD_DNS_DOMAINS = ['sslip.io', 'nip.io', 'xip.io', 'traefik.me', 'localtest.me', 'lvh.me', 'vcap.me'];

export type QaapRemoteSshHostRejection =
    | 'empty'
    | 'too-long'
    | 'wildcard'
    | 'not-a-host'
    /** Looks like an IP address but not in its canonical spelling (decimal, octal, hex, short, zone id). */
    | 'invalid-address'
    /** A valid IP address that is not a public unicast address. */
    | 'blocked-address'
    | 'single-label'
    | 'internal'
    | 'wildcard-dns'
    | 'product-domain';

export type QaapRemoteSshHostVerdict =
    | { readonly ok: true; readonly host: string; readonly kind: 'name' | 'ip' }
    | { readonly ok: false; readonly code: QaapRemoteSshHostRejection; readonly message: string };

/**
 * Decides which servers a user may register: one public host name, or one public IP literal, exactly as a person
 * would type it. The accepted form is deliberately narrow: lower-case ASCII (punycode) name, or the canonical
 * spelling of a globally routable address; never a name or address of ours, of a private network, of the cloud
 * metadata service, nor any spelling that only some parsers read as an address.
 *
 * It is the SSH variant of the egress host validator of `qaap-cloud-workspace` (that package sits above this one
 * in the layering, so it cannot be imported): the name rules are the same, and public IP literals are accepted
 * here because they are how most VPSs are addressed. It does no DNS: a name that resolves to a private address is
 * stopped by the egress proxy (and by {@link QaapRemoteSshAddressClassifier} on the resolved address in F2b).
 */
@injectable()
export class QaapRemoteSshHostValidator {

    @inject(QaapRemoteSshAddressClassifier)
    protected readonly classifier: QaapRemoteSshAddressClassifier;

    /** The platform's own addresses and the operator's block list. Optional only so that bare test wiring keeps working. */
    @inject(QaapRemoteSshPlatformAddresses) @optional()
    protected readonly platformAddresses: QaapRemoteSshPlatformAddresses | undefined;

    validate(raw: unknown): QaapRemoteSshHostVerdict {
        if (typeof raw !== 'string' || !raw.trim()) {
            return this.reject('empty', nls.localize('theia/qaap-remote/enterAHostNameOrAn', 'Enter a host name or an IP address.'));
        }
        const trimmed = raw.trim();
        if (trimmed.length > MAX_HOST_LENGTH * 2) {
            return this.reject('too-long', nls.localize('theia/qaap-remote/thatHostNameIsTooLong', 'That host name is too long.'));
        }
        if (trimmed.includes('*') || trimmed.startsWith('.')) {
            return this.reject('wildcard', nls.localize('theia/qaap-remote/wildcardsAreNotAllowedEnterThe', 'Wildcards are not allowed; enter the exact host.'));
        }
        // Control characters, whitespace, userinfo, path, query and escapes never belong in a host.
        if (/[\s\u0000-\u001f\u007f/\\?#@%]/.test(trimmed)) {
            return this.reject('not-a-host', nls.localize('theia/qaap-remote/enterOnlyTheHostNameOr', 'Enter only the host name or IP address, without user, port or path.'));
        }
        const direct = this.classifier.classify(trimmed);
        if (direct.kind === 'public') {
            // The platform's own address (`QAAP_PUBLIC_HOST` may be an IP, or a name that resolves to one) is as off limits as its name.
            if (this.isProductHost(direct.address)) {
                return this.reject('product-domain', nls.localize('theia/qaap-remote/thisHostBelongsToThePlatform', 'This host belongs to the platform and cannot be added.'));
            }
            const blocked = this.platformAddresses?.check(direct.address);
            if (blocked === 'platform') {
                return this.reject('product-domain', nls.localize('theia/qaap-remote/thisHostBelongsToThePlatform', 'This host belongs to the platform and cannot be added.'));
            }
            if (blocked === 'configured') {
                return this.reject('blocked-address', nls.localize('theia/qaap-remote/thatAddressIsNotAllowedUse', 'That address is not allowed. Use the public address of your server.'));
            }
            return { ok: true, host: direct.address, kind: 'ip' };
        }
        if (direct.kind === 'blocked') {
            return this.reject('blocked-address', nls.localize('theia/qaap-remote/thatAddressIsPrivateOrReserved', 'That address is private or reserved. Use the public address of your server.'));
        }
        if (direct.kind === 'malformed' && /^[[0-9a-f:.%\]]+$/i.test(trimmed)) {
            return this.reject('invalid-address', nls.localize('theia/qaap-remote/writeTheIpAddressInIts', 'Write the IP address in its standard form, for example 203.0.113.7 (without leading zeros).'));
        }
        // A name: no brackets, no colon (a port, or an IPv6 address the classifier already judged).
        if (/[:[\]]/.test(trimmed)) {
            return this.reject('not-a-host', nls.localize('theia/qaap-remote/enterOnlyTheHostNameOr', 'Enter only the host name or IP address, without user, port or path.'));
        }
        const ascii = domainToASCII(trimmed.replace(/\.$/, '')).toLowerCase();
        if (!ascii) {
            return this.reject('not-a-host', nls.localize('theia/qaap-remote/thatIsNotAValidHost', 'That is not a valid host name.'));
        }
        if (ascii.length > MAX_HOST_LENGTH) {
            return this.reject('too-long', nls.localize('theia/qaap-remote/thatHostNameIsTooLong', 'That host name is too long.'));
        }
        // Full-width digits, ideographic dots and the like: the WHATWG parser turns them into an address.
        if (this.classifier.classify(ascii).kind !== 'not-an-ip') {
            return this.reject('invalid-address', nls.localize('theia/qaap-remote/writeTheIpAddressInIts', 'Write the IP address in its standard form, for example 203.0.113.7 (without leading zeros).'));
        }
        const labels = ascii.split('.');
        const lastLabel = labels[labels.length - 1];
        // No top-level domain is all digits or `0x…`: that is how obfuscated addresses (`1.2.3.4.5`) look.
        if (/^(0x[0-9a-f]*|\d+)$/i.test(lastLabel)) {
            return this.reject('invalid-address', nls.localize('theia/qaap-remote/writeTheIpAddressInIts', 'Write the IP address in its standard form, for example 203.0.113.7 (without leading zeros).'));
        }
        if (ascii === 'localhost' || INTERNAL_SUFFIXES.some(suffix => ascii.endsWith(suffix))) {
            return this.reject('internal', nls.localize('theia/qaap-remote/internalHostNamesAreNotAllowed', 'Internal host names are not allowed.'));
        }
        if (labels.length < 2) {
            return this.reject('single-label', nls.localize('theia/qaap-remote/useAFullyQualifiedHostName', 'Use a fully qualified host name.'));
        }
        if (labels.some(label => !label || label.length > MAX_LABEL_LENGTH || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))) {
            return this.reject('not-a-host', nls.localize('theia/qaap-remote/thatIsNotAValidHost', 'That is not a valid host name.'));
        }
        if (this.isProductHost(ascii)) {
            return this.reject('product-domain', nls.localize('theia/qaap-remote/thisHostBelongsToThePlatform', 'This host belongs to the platform and cannot be added.'));
        }
        if (WILDCARD_DNS_DOMAINS.some(domain => ascii === domain || ascii.endsWith(`.${domain}`))) {
            return this.reject('wildcard-dns', nls.localize('theia/qaap-remote/namesFromWildcardDnsServicesAre', 'Names from wildcard DNS services are not allowed. Use the public IP address of your server.'));
        }
        return { ok: true, host: ascii, kind: 'name' };
    }

    protected isProductHost(host: string): boolean {
        const blocked = new Set<string>([QAAP_PRODUCT_DOMAIN]);
        const configured = this.configuredPublicHost();
        if (configured) {
            blocked.add(configured);
        }
        for (const name of this.platformAddresses?.hostNames() ?? []) {
            blocked.add(name);
        }
        for (const domain of blocked) {
            if (host === domain || host.endsWith(`.${domain}`)) {
                return true;
            }
        }
        return false;
    }

    /**
     * `QAAP_PUBLIC_HOST` as a bare host name or address (it may be written with a scheme, a port or a path).
     * An address is returned in canonical form, so that registering the platform's own IP is refused too.
     */
    protected configuredPublicHost(): string | undefined {
        const raw = process.env.QAAP_PUBLIC_HOST?.trim();
        if (!raw) {
            return undefined;
        }
        const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
        const hostPart = withoutScheme.split(/[/?#]/, 1)[0].replace(/:\d+$/, '');
        const verdict = this.classifier.classify(hostPart);
        if (verdict.kind === 'public' || verdict.kind === 'blocked') {
            return verdict.address;
        }
        const ascii = domainToASCII(hostPart).toLowerCase();
        return ascii || undefined;
    }

    protected reject(code: QaapRemoteSshHostRejection, message: string): QaapRemoteSshHostVerdict {
        return { ok: false, code, message };
    }
}
