// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
    QAAP_REMOTE_SSH_FINGERPRINT_PATTERN,
    QAAP_REMOTE_SSH_KEY_TYPE_PATTERN,
    QaapRemoteSshHostKeyPin,
} from '../common/qaap-remote-ssh-protocol';

/** Which server a host key was presented by. `owner` is the normalized login. */
export interface QaapRemoteHostKeyTarget {
    readonly owner: string;
    /** The GitHub account id of the owner. Required by the registry-backed verifier (without it nothing is found). */
    readonly ownerGithubId?: number;
    readonly hostId: string;
}

/**
 * What a connection does with the host key a server presented (trust on first use):
 * - `accept`: it is exactly the key the user confirmed. Carry on.
 * - `confirm`: nothing was confirmed yet. Stop, show `presented` to the user and connect again after they confirm it.
 * - `reject`: the server presents a different key than the confirmed one. Stop for good: only the user, from Settings,
 *   can forget the old fingerprint (a changed key is either a reinstalled server or a man in the middle, and only
 *   they can tell).
 */
export type QaapRemoteHostKeyDecision =
    | { readonly kind: 'accept'; readonly presented: QaapRemoteSshHostKeyPin }
    | { readonly kind: 'confirm'; readonly presented: QaapRemoteSshHostKeyPin }
    | {
        readonly kind: 'reject';
        readonly reason: 'changed' | 'algorithm-changed' | 'malformed-key';
        readonly expected: QaapRemoteSshHostKeyPin;
        readonly presented?: QaapRemoteSshHostKeyPin;
    };

/**
 * The seam F2b plugs into the `hostVerifier` of `ssh2`: the connection hands over the raw host key and aborts unless
 * the answer is `accept`. Implementations must be deterministic and must not touch the network.
 *
 * ```ts
 * hostVerifier: (key: Buffer, verify: (valid: boolean) => void) =>
 *     void verifier.verify(target, key).then(decision => { outcome = decision; verify(decision.kind === 'accept'); })
 * ```
 *
 * The `ssh2` option `algorithms.serverHostKey` is set from {@link QaapRemoteHostKeyPolicy.serverHostKeyAlgorithms},
 * so a server that offers several keys is always asked for the one that was pinned.
 */
export interface QaapRemoteHostKeyVerifier {
    verify(target: QaapRemoteHostKeyTarget, rawKey: Buffer): Promise<QaapRemoteHostKeyDecision>;
}

export const QaapRemoteHostKeyVerifier = Symbol('QaapRemoteHostKeyVerifier');

/** Host key algorithms Qaaq asks a server for the first time, strongest first (names as `ssh2` spells them). */
const FIRST_CONTACT_ALGORITHMS: readonly string[] = [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'rsa-sha2-512',
    'rsa-sha2-256',
];

/**
 * The pure half of TOFU: fingerprints the way OpenSSH prints them, and the accept / confirm / reject decision.
 * No state, no I/O.
 */
@injectable()
export class QaapRemoteHostKeyPolicy {

    /** `SHA256:<base64 without padding>` of the raw host key blob: what `ssh-keygen -lf` prints. */
    fingerprint(rawKey: Buffer): string {
        return `SHA256:${createHash('sha256').update(rawKey).digest('base64').replace(/=+$/, '')}`;
    }

    /** The key type named at the start of the blob (`ssh-ed25519`, `ssh-rsa`…), or `undefined` for a blob that is not an SSH public key. */
    keyType(rawKey: Buffer): string | undefined {
        if (!Buffer.isBuffer(rawKey) || rawKey.length < 5) {
            return undefined;
        }
        const length = rawKey.readUInt32BE(0);
        if (length < 1 || length > 64 || rawKey.length < 4 + length) {
            return undefined;
        }
        const type = rawKey.subarray(4, 4 + length).toString('latin1');
        return QAAP_REMOTE_SSH_KEY_TYPE_PATTERN.test(type) ? type : undefined;
    }

    /** What a presented key looks like when stored or shown, or `undefined` for a blob that is not an SSH public key. */
    describe(rawKey: Buffer): QaapRemoteSshHostKeyPin | undefined {
        const algorithm = this.keyType(rawKey);
        return algorithm ? { algorithm, fingerprint: this.fingerprint(rawKey) } : undefined;
    }

    /**
     * Compares the presented key with the confirmed one (`undefined`: none yet). The algorithm is part of the
     * identity: a server that suddenly answers with another key type is stopped like one whose key changed, because
     * it is not the key the user confirmed.
     */
    decide(confirmed: QaapRemoteSshHostKeyPin | undefined, rawKey: Buffer): QaapRemoteHostKeyDecision {
        const presented = this.describe(rawKey);
        if (!presented) {
            return {
                kind: 'reject',
                reason: 'malformed-key',
                expected: confirmed ?? { algorithm: 'unknown', fingerprint: 'unknown' },
            };
        }
        if (!confirmed) {
            return { kind: 'confirm', presented };
        }
        if (confirmed.algorithm !== presented.algorithm) {
            return { kind: 'reject', reason: 'algorithm-changed', expected: confirmed, presented };
        }
        return this.sameFingerprint(confirmed.fingerprint, presented.fingerprint)
            ? { kind: 'accept', presented }
            : { kind: 'reject', reason: 'changed', expected: confirmed, presented };
    }

    /**
     * The `ssh2` `algorithms.serverHostKey` list for a server: only the pinned key type once there is one (so the
     * server cannot answer with a key the user never saw), the strong-first list otherwise.
     */
    serverHostKeyAlgorithms(confirmed: QaapRemoteSshHostKeyPin | undefined): string[] {
        if (!confirmed) {
            return [...FIRST_CONTACT_ALGORITHMS];
        }
        // The blob of an RSA key says `ssh-rsa`; the signature algorithms it is offered under are the SHA-2 ones.
        return confirmed.algorithm === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [confirmed.algorithm];
    }

    /**
     * A fingerprint as a person types or pastes it (`SHA256:…`, with or without the `=` padding some tools add),
     * normalized to the OpenSSH form, or `undefined` when it is not the SHA-256 of anything.
     */
    parseFingerprint(text: unknown): string | undefined {
        if (typeof text !== 'string') {
            return undefined;
        }
        const normalized = text.trim().replace(/=+$/, '');
        if (!QAAP_REMOTE_SSH_FINGERPRINT_PATTERN.test(normalized)) {
            return undefined;
        }
        // 43 base64 characters carry 258 bits: the last one must not set the two unused bits, or the digest is not canonical.
        const digest = Buffer.from(normalized.slice('SHA256:'.length), 'base64');
        return digest.length === 32 && `SHA256:${digest.toString('base64').replace(/=+$/, '')}` === normalized ? normalized : undefined;
    }

    /** A pin from user input, or `undefined` when the algorithm or the fingerprint is not valid. */
    parsePin(algorithm: unknown, fingerprint: unknown): QaapRemoteSshHostKeyPin | undefined {
        const parsed = this.parseFingerprint(fingerprint);
        if (!parsed || typeof algorithm !== 'string' || !QAAP_REMOTE_SSH_KEY_TYPE_PATTERN.test(algorithm)) {
            return undefined;
        }
        return { algorithm, fingerprint: parsed };
    }

    protected sameFingerprint(left: string, right: string): boolean {
        const a = Buffer.from(left, 'utf8');
        const b = Buffer.from(right, 'utf8');
        return a.length === b.length && timingSafeEqual(a, b);
    }
}
