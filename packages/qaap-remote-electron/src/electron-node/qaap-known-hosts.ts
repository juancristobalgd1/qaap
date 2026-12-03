// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** One usable line of an OpenSSH `known_hosts` file. */
export interface QaapKnownHostEntry {
    /** `@revoked` lines block a key everywhere they match; `@cert-authority` lines are not supported and are skipped. */
    readonly marker?: '@revoked';
    /** Plain host patterns (`host`, `[host]:port`, wildcards, `!negated`). Empty for hashed entries. */
    readonly patterns: readonly string[];
    /** Present for hashed entries (`|1|salt|hash`). */
    readonly hashed?: { readonly salt: Buffer; readonly hash: Buffer };
    readonly keyType: string;
    readonly key: Buffer;
    readonly source: string;
}

export type QaapKnownHostLookup =
    /** The presented key is listed for the host. */
    | { readonly status: 'match' }
    /** No entry for the host at all. */
    | { readonly status: 'unknown' }
    /** The host is known, but only with other key types (never with the presented type). */
    | { readonly status: 'other-key-type'; readonly knownKeyTypes: readonly string[] }
    /** The host has an entry of the presented key type with a different key: possible man-in-the-middle. */
    | { readonly status: 'changed'; readonly knownFingerprints: readonly string[] }
    /** The presented key is marked `@revoked`. */
    | { readonly status: 'revoked' };

/** Where a host is looked up: the name the user typed or the config resolved, and the TCP port. */
export interface QaapSshHostTarget {
    readonly host: string;
    readonly port: number;
}

/** `SHA256:` fingerprint of an SSH public key blob, the way OpenSSH prints it. */
export function qaapSshFingerprint(key: Buffer): string {
    return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

/** Key type string embedded at the start of an SSH public key blob (RFC 4253 `string` + data). */
export function qaapSshKeyBlobType(key: Buffer): string | undefined {
    if (key.length < 4) {
        return undefined;
    }
    const length = key.readUInt32BE(0);
    if (length === 0 || 4 + length > key.length) {
        return undefined;
    }
    return key.subarray(4, 4 + length).toString('latin1');
}

/** The `ssh2` `serverHostKey` algorithm names that negotiate a host key of the given known_hosts key type. */
export function qaapSshHostKeyAlgorithms(keyType: string): string[] {
    return keyType === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [keyType];
}

/**
 * Reads and appends OpenSSH `known_hosts` files (`~/.ssh/known_hosts`, plus `/etc/ssh/ssh_known_hosts` read-only).
 *
 * Supports plain and hashed (`|1|`) host fields, `[host]:port`, `*`/`?` wildcards, negation and `@revoked`.
 * New hosts are appended as plain text lines (OpenSSH's `HashKnownHosts` is not applied).
 */
@injectable()
export class QaapKnownHosts {

    /** The file new host keys are appended to. */
    protected getUserFile(): string {
        return path.join(os.homedir(), '.ssh', 'known_hosts');
    }

    /** System-wide files, consulted but never written. */
    protected getGlobalFiles(): string[] {
        return process.platform === 'win32' ? [] : ['/etc/ssh/ssh_known_hosts'];
    }

    /** Compares the presented key with every matching entry. */
    async lookup(target: QaapSshHostTarget, key: Buffer): Promise<QaapKnownHostLookup> {
        const entries = await this.entriesFor(target);
        const keyType = qaapSshKeyBlobType(key);
        if (entries.some(entry => entry.marker === '@revoked' && entry.key.equals(key))) {
            return { status: 'revoked' };
        }
        const known = entries.filter(entry => entry.marker === undefined);
        if (known.some(entry => entry.key.equals(key))) {
            return { status: 'match' };
        }
        if (known.length === 0) {
            return { status: 'unknown' };
        }
        const sameType = known.filter(entry => entry.keyType === keyType);
        if (sameType.length > 0) {
            return { status: 'changed', knownFingerprints: sameType.map(entry => qaapSshFingerprint(entry.key)) };
        }
        return { status: 'other-key-type', knownKeyTypes: Array.from(new Set(known.map(entry => entry.keyType))) };
    }

    /** Key types already recorded for a host, so the handshake can prefer them (as OpenSSH does). */
    async knownKeyTypes(target: QaapSshHostTarget): Promise<string[]> {
        const entries = await this.entriesFor(target);
        return Array.from(new Set(entries.filter(entry => entry.marker === undefined).map(entry => entry.keyType)));
    }

    /** Appends the host key to `~/.ssh/known_hosts`, creating `~/.ssh` (0700) and the file (0600) when missing. */
    async add(target: QaapSshHostTarget, key: Buffer): Promise<void> {
        const keyType = qaapSshKeyBlobType(key);
        if (!keyType) {
            throw new Error('Cannot record a host key without a key type.');
        }
        const file = this.getUserFile();
        await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        let prefix = '';
        try {
            const existing = await fs.promises.readFile(file, 'utf8');
            if (existing.length > 0 && !existing.endsWith('\n')) {
                prefix = '\n';
            }
        } catch {
            // The file does not exist yet.
        }
        const line = `${prefix}${QaapKnownHosts.hostField(target)} ${keyType} ${key.toString('base64')}\n`;
        await fs.promises.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
    }

    protected async entriesFor(target: QaapSshHostTarget): Promise<QaapKnownHostEntry[]> {
        const names = QaapKnownHosts.candidateNames(target);
        const entries: QaapKnownHostEntry[] = [];
        for (const file of [this.getUserFile(), ...this.getGlobalFiles()]) {
            let content: string;
            try {
                content = await fs.promises.readFile(file, 'utf8');
            } catch {
                continue;
            }
            for (const entry of QaapKnownHosts.parse(content, file)) {
                if (QaapKnownHosts.matches(entry, names)) {
                    entries.push(entry);
                }
            }
        }
        return entries;
    }

}

export namespace QaapKnownHosts {

    /** How OpenSSH writes the host field: the bare name on port 22, `[name]:port` otherwise. */
    export function hostField(target: QaapSshHostTarget): string {
        const host = normalizeHost(target.host);
        return target.port === 22 ? host : `[${host}]:${target.port}`;
    }

    /** The names a host is looked up under. */
    export function candidateNames(target: QaapSshHostTarget): string[] {
        return [hostField(target)];
    }

    function normalizeHost(host: string): string {
        return host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    }

    /** Parses the entries of a `known_hosts` file. Malformed, `@cert-authority` and comment lines are dropped. */
    export function parse(content: string, source: string): QaapKnownHostEntry[] {
        const entries: QaapKnownHostEntry[] = [];
        for (const rawLine of content.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) {
                continue;
            }
            const tokens = line.split(/\s+/);
            let marker: '@revoked' | undefined;
            if (tokens[0].startsWith('@')) {
                if (tokens[0] !== '@revoked') {
                    continue;
                }
                marker = '@revoked';
                tokens.shift();
            }
            if (tokens.length < 3) {
                continue;
            }
            const [hostsField, keyType, keyBase64] = tokens;
            const key = Buffer.from(keyBase64, 'base64');
            if (qaapSshKeyBlobType(key) !== keyType) {
                continue;
            }
            const hashed = parseHashedField(hostsField);
            if (hostsField.startsWith('|') && !hashed) {
                continue;
            }
            entries.push({
                marker,
                patterns: hashed ? [] : hostsField.split(',').filter(Boolean),
                hashed,
                keyType,
                key,
                source
            });
        }
        return entries;
    }

    function parseHashedField(field: string): { salt: Buffer; hash: Buffer } | undefined {
        const parts = field.split('|');
        // `|1|<salt>|<hash>` splits into ['', '1', salt, hash]
        if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') {
            return undefined;
        }
        const salt = Buffer.from(parts[2], 'base64');
        const hash = Buffer.from(parts[3], 'base64');
        return salt.length > 0 && hash.length > 0 ? { salt, hash } : undefined;
    }

    /** Whether the entry's host field covers one of the candidate names. */
    export function matches(entry: QaapKnownHostEntry, names: readonly string[]): boolean {
        if (entry.hashed) {
            const { salt, hash } = entry.hashed;
            return names.some(name => {
                const digest = crypto.createHmac('sha1', salt).update(name).digest();
                return digest.length === hash.length && crypto.timingSafeEqual(digest, hash);
            });
        }
        let positive = false;
        for (const pattern of entry.patterns) {
            const negated = pattern.startsWith('!');
            const regex = patternToRegExp(negated ? pattern.slice(1) : pattern);
            if (names.some(name => regex.test(name))) {
                if (negated) {
                    return false;
                }
                positive = true;
            }
        }
        return positive;
    }

    function patternToRegExp(pattern: string): RegExp {
        const source = pattern.toLowerCase()
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        return new RegExp(`^${source}$`);
    }
}
