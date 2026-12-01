// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { domainToASCII } from 'node:url';
import * as net from 'node:net';

/** Hosts under the product's own domain are never reachable from a workspace, even by exact name. */
const QAAP_PRODUCT_DOMAIN = 'qaaq.dev';
const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
/** Suffixes that name machines on a private network, not the public Internet. */
const INTERNAL_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.localdomain', '.invalid'];

export type QaapTenantEgressHostVerdict =
    | { readonly ok: true; readonly host: string }
    | { readonly ok: false; readonly code: QaapTenantEgressHostRejection; readonly message: string };

export type QaapTenantEgressHostRejection =
    | 'empty'
    | 'too-long'
    | 'wildcard'
    | 'not-a-host'
    | 'ip-literal'
    | 'single-label'
    | 'internal'
    | 'product-domain';

/**
 * Decides which host names a user may open for their own workspace. The result is written into a Squid
 * `dstdomain` list, so the accepted form is deliberately narrow: one lower-case ASCII (punycode) host,
 * matched exactly (no leading dot, no wildcard), never an address and never a name of ours or of a private network.
 */
@injectable()
export class QaapTenantEgressHostValidator {

    validate(raw: unknown): QaapTenantEgressHostVerdict {
        if (typeof raw !== 'string' || !raw.trim()) {
            return this.reject('empty', 'Enter a host name.');
        }
        const trimmed = raw.trim();
        if (trimmed.length > MAX_HOST_LENGTH * 2) {
            return this.reject('too-long', 'That host name is too long.');
        }
        if (trimmed.includes('*') || trimmed.startsWith('.')) {
            return this.reject('wildcard', 'Wildcards are not allowed; allow the exact host.');
        }
        if (net.isIP(trimmed.replace(/^\[|\]$/g, '')) !== 0) {
            return this.reject('ip-literal', 'IP addresses are not allowed; use a host name.');
        }
        // A bare host: no scheme, path, query, credentials, port or whitespace/control characters.
        if (/[\s\u0000-\u001f\u007f/\\?#@:%[\]]/.test(trimmed)) {
            return this.reject('not-a-host', 'Enter only the host name, without scheme, port or path.');
        }
        const ascii = domainToASCII(trimmed.replace(/\.$/, '')).toLowerCase();
        if (!ascii) {
            return this.reject('not-a-host', 'That is not a valid host name.');
        }
        if (ascii.length > MAX_HOST_LENGTH) {
            return this.reject('too-long', 'That host name is too long.');
        }
        // Addresses in any spelling (decimal, hex, octal, short forms) are normalized by the WHATWG parser.
        if (net.isIP(ascii) !== 0 || this.looksLikeNumericAddress(ascii)) {
            return this.reject('ip-literal', 'IP addresses are not allowed; use a host name.');
        }
        const labels = ascii.split('.');
        if (labels.length < 2) {
            return this.reject('single-label', 'Use a fully qualified host name.');
        }
        if (labels.some(label => !label || label.length > MAX_LABEL_LENGTH || !/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(label))) {
            return this.reject('not-a-host', 'That is not a valid host name.');
        }
        if (ascii === 'localhost' || INTERNAL_SUFFIXES.some(suffix => ascii.endsWith(suffix))) {
            return this.reject('internal', 'Internal host names are not allowed.');
        }
        if (this.isProductHost(ascii)) {
            return this.reject('product-domain', 'This host belongs to the platform and cannot be added.');
        }
        return { ok: true, host: ascii };
    }

    protected isProductHost(host: string): boolean {
        const blocked = new Set<string>([QAAP_PRODUCT_DOMAIN]);
        const configured = this.configuredPublicHost();
        if (configured) {
            blocked.add(configured);
        }
        for (const domain of blocked) {
            if (host === domain || host.endsWith(`.${domain}`)) {
                return true;
            }
        }
        return false;
    }

    /** `QAAP_PUBLIC_HOST` as a bare host name (it may be written with a scheme, a port or a path). */
    protected configuredPublicHost(): string | undefined {
        const raw = process.env.QAAP_PUBLIC_HOST?.trim();
        if (!raw) {
            return undefined;
        }
        const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
        const hostPart = withoutScheme.split(/[/?#]/, 1)[0].replace(/:\d+$/, '');
        const ascii = domainToASCII(hostPart).toLowerCase();
        return ascii || undefined;
    }

    /** `1.2.3`, `0x7f.1`, `2130706433`: everything a URL parser would read as an IPv4 address. */
    protected looksLikeNumericAddress(host: string): boolean {
        const last = host.split('.').pop() ?? '';
        return /^(0x[0-9a-f]*|\d+)$/i.test(last);
    }

    protected reject(code: QaapTenantEgressHostRejection, message: string): QaapTenantEgressHostVerdict {
        return { ok: false, code, message };
    }
}
