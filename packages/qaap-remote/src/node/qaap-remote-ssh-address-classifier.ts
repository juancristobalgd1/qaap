// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as net from 'node:net';

/**
 * What an IP address is, as far as "may Qaaq open an SSH connection to it" is concerned.
 *
 * - `public`: a globally routable unicast address, in its canonical spelling.
 * - `blocked`: an address that is valid but never reachable from here (loopback, private network, link-local and
 *   cloud-metadata, carrier-grade NAT, documentation, multicast, IPv4-in-IPv6 and every other tunnelling prefix).
 * - `malformed`: it looks like an address but is not the canonical dotted-quad / RFC 5952 IPv6 form. This is the
 *   bucket of every spelling a resolver or a URL parser would read differently from a human (`2130706433`,
 *   `0177.0.0.1`, `0x7f.1`, `127.1`, zone ids): they are refused instead of normalized.
 * - `not-an-ip`: not an address at all (a host name, probably).
 */
export type QaapRemoteSshAddressVerdict =
    | { readonly kind: 'public'; readonly family: 4 | 6; readonly address: string }
    | { readonly kind: 'blocked'; readonly family: 4 | 6; readonly address: string; readonly reason: string }
    | { readonly kind: 'malformed' }
    | { readonly kind: 'not-an-ip' };

/** `[base, prefix length, reason]`. */
type Cidr4 = readonly [string, number, string];

/** IANA special-purpose IPv4 registry, minus the ranges that are plain public unicast. */
const BLOCKED_IPV4: readonly Cidr4[] = [
    ['0.0.0.0', 8, 'this network (0.0.0.0/8)'],
    ['10.0.0.0', 8, 'private network (10.0.0.0/8)'],
    ['100.64.0.0', 10, 'carrier-grade NAT (100.64.0.0/10)'],
    ['127.0.0.0', 8, 'loopback (127.0.0.0/8)'],
    ['169.254.0.0', 16, 'link-local and cloud metadata (169.254.0.0/16)'],
    ['172.16.0.0', 12, 'private network (172.16.0.0/12)'],
    ['192.0.0.0', 24, 'IETF protocol assignments (192.0.0.0/24)'],
    ['192.0.2.0', 24, 'documentation (192.0.2.0/24)'],
    ['192.88.99.0', 24, '6to4 relay anycast (192.88.99.0/24)'],
    ['192.168.0.0', 16, 'private network (192.168.0.0/16)'],
    ['198.18.0.0', 15, 'benchmarking (198.18.0.0/15)'],
    ['198.51.100.0', 24, 'documentation (198.51.100.0/24)'],
    ['203.0.113.0', 24, 'documentation (203.0.113.0/24)'],
    ['224.0.0.0', 4, 'multicast (224.0.0.0/4)'],
    ['240.0.0.0', 4, 'reserved and broadcast (240.0.0.0/4)'],
];

/** Inside `2000::/3`, the prefixes that are not plain global unicast: `[first hextets, prefix bits, reason]`. */
const BLOCKED_IPV6_IN_GLOBAL_UNICAST: ReadonlyArray<readonly [readonly number[], number, string]> = [
    [[0x2001, 0x0000], 32, 'Teredo (2001::/32)'],
    [[0x2001, 0x0002], 48, 'benchmarking (2001:2::/48)'],
    [[0x2001, 0x0010], 28, 'ORCHID (2001:10::/28)'],
    [[0x2001, 0x0020], 28, 'ORCHIDv2 (2001:20::/28)'],
    [[0x2001, 0x0db8], 32, 'documentation (2001:db8::/32)'],
    [[0x2002], 16, '6to4 (2002::/16)'],
    [[0x3fff], 20, 'documentation (3fff::/20)'],
];

/**
 * Classifies the textual form of an IP address. Pure: it never resolves a name and never touches the network.
 * F2b calls it again on the address a host name resolved to (DNS rebinding), with the same rules.
 */
@injectable()
export class QaapRemoteSshAddressClassifier {

    classify(raw: string): QaapRemoteSshAddressVerdict {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text) {
            return { kind: 'not-an-ip' };
        }
        const bracketed = text.startsWith('[') && text.endsWith(']');
        const bare = bracketed ? text.slice(1, -1) : text;
        if (bare.includes(':') || bracketed) {
            return this.classifyIpv6(bare);
        }
        if (/^(0x[0-9a-f]*|\d+)(\.(0x[0-9a-f]*|\d+))*$/i.test(bare)) {
            return this.classifyIpv4(bare);
        }
        return { kind: 'not-an-ip' };
    }

    protected classifyIpv4(text: string): QaapRemoteSshAddressVerdict {
        const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
        if (!match) {
            return { kind: 'malformed' };
        }
        const octets = match.slice(1).map(part => ({ part, value: Number(part) }));
        // `010` is 8 to a libc resolver and 10 to a human: refuse the ambiguity instead of picking one.
        if (octets.some(({ part, value }) => value > 255 || (part.length > 1 && part.startsWith('0')))) {
            return { kind: 'malformed' };
        }
        const address = octets.map(({ value }) => value).join('.');
        const value = octets.reduce((total, { value: octet }) => total * 256 + octet, 0);
        for (const [base, prefix, reason] of BLOCKED_IPV4) {
            if (this.inIpv4Range(value, base, prefix)) {
                return { kind: 'blocked', family: 4, address, reason };
            }
        }
        return { kind: 'public', family: 4, address };
    }

    protected inIpv4Range(value: number, base: string, prefix: number): boolean {
        const baseValue = base.split('.').reduce((total, octet) => total * 256 + Number(octet), 0);
        const size = 2 ** (32 - prefix);
        return value >= baseValue && value < baseValue + size;
    }

    protected classifyIpv6(text: string): QaapRemoteSshAddressVerdict {
        if (text.includes('%') || !net.isIPv6(text)) {
            return { kind: 'malformed' };
        }
        const hextets = this.expandIpv6(text);
        if (!hextets) {
            return { kind: 'malformed' };
        }
        const address = this.formatIpv6(hextets);
        const blocked = (reason: string): QaapRemoteSshAddressVerdict => ({ kind: 'blocked', family: 6, address, reason });
        if (hextets.every(hextet => hextet === 0)) {
            return blocked('unspecified address (::)');
        }
        if (hextets.slice(0, 7).every(hextet => hextet === 0) && hextets[7] === 1) {
            return blocked('loopback (::1)');
        }
        if (hextets.slice(0, 5).every(hextet => hextet === 0) && hextets[5] === 0xffff) {
            return blocked('IPv4-mapped address (::ffff:0:0/96)');
        }
        if (hextets[0] === 0x0064 && hextets[1] === 0xff9b) {
            return blocked('NAT64 (64:ff9b::/16)');
        }
        if ((hextets[0] & 0xfe00) === 0xfc00) {
            return blocked('unique local address (fc00::/7)');
        }
        if ((hextets[0] & 0xffc0) === 0xfe80) {
            return blocked('link-local (fe80::/10)');
        }
        if ((hextets[0] & 0xff00) === 0xff00) {
            return blocked('multicast (ff00::/8)');
        }
        // Everything that is not in the global unicast block 2000::/3 is either special or unallocated.
        if ((hextets[0] & 0xe000) !== 0x2000) {
            return blocked('not a global unicast address (outside 2000::/3)');
        }
        for (const [prefix, bits, reason] of BLOCKED_IPV6_IN_GLOBAL_UNICAST) {
            if (this.hasIpv6Prefix(hextets, prefix, bits)) {
                return blocked(reason);
            }
        }
        return { kind: 'public', family: 6, address };
    }

    protected hasIpv6Prefix(hextets: readonly number[], prefix: readonly number[], bits: number): boolean {
        let remaining = bits;
        for (let index = 0; remaining > 0; index++, remaining -= 16) {
            const width = Math.min(16, remaining);
            const mask = (0xffff << (16 - width)) & 0xffff;
            const expected = index < prefix.length ? prefix[index] : 0;
            if ((hextets[index] & mask) !== (expected & mask)) {
                return false;
            }
        }
        return true;
    }

    /** Eight 16-bit groups, or `undefined` for a spelling `net.isIPv6` accepted but this parser does not understand. */
    protected expandIpv6(text: string): number[] | undefined {
        let head = text;
        const dotted = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
        if (dotted) {
            const octets = dotted[2].split('.').map(Number);
            if (octets.some(octet => octet > 255)) {
                return undefined;
            }
            head = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
        }
        const halves = head.split('::');
        if (halves.length > 2) {
            return undefined;
        }
        const toGroups = (part: string): number[] => part === '' ? [] : part.split(':').map(group => Number.parseInt(group, 16));
        const left = toGroups(halves[0]);
        const tail = halves.length === 2 ? toGroups(halves[1]) : [];
        const missing = 8 - left.length - tail.length;
        if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
            return undefined;
        }
        const groups = [...left, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
        return groups.length === 8 && groups.every(group => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined;
    }

    /** RFC 5952: lower case, no leading zeros, the longest run of two or more zero groups compressed. */
    protected formatIpv6(hextets: readonly number[]): string {
        let bestStart = -1;
        let bestLength = 0;
        for (let start = 0; start < 8;) {
            if (hextets[start] !== 0) {
                start++;
                continue;
            }
            let end = start;
            while (end < 8 && hextets[end] === 0) {
                end++;
            }
            if (end - start > bestLength) {
                bestStart = start;
                bestLength = end - start;
            }
            start = end;
        }
        const groups = hextets.map(hextet => hextet.toString(16));
        if (bestLength < 2) {
            return groups.join(':');
        }
        const before = groups.slice(0, bestStart).join(':');
        const after = groups.slice(bestStart + bestLength).join(':');
        return `${before}::${after}`;
    }
}
