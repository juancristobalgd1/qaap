// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapKnownHostLookup, QaapKnownHosts, QaapSshHostTarget, qaapSshFingerprint, qaapSshKeyBlobType } from './qaap-known-hosts';

/** What the user is shown for a host key. */
export interface QaapHostKeyInfo {
    readonly target: QaapSshHostTarget;
    /** Key type, e.g. `ssh-ed25519`. */
    readonly keyType: string;
    /** `SHA256:…` fingerprint, as `ssh-keygen -lf` prints it. */
    readonly fingerprint: string;
}

/** The user-facing side of host-key verification; the connection provider implements it with QuickInput and messages. */
export interface QaapHostKeyPrompt {
    /**
     * First contact with the host (or a new key type for a known host): asks whether to trust the key, like
     * OpenSSH's "Are you sure you want to continue connecting?". `knownKeyTypes` is set when the host is already
     * known with other key types. `token` is cancelled when the connection goes away, which closes the question
     * (and the answer then counts as no).
     */
    confirmUnknownHost(info: QaapHostKeyInfo, knownKeyTypes?: readonly string[], token?: CancellationToken): Promise<boolean>;
    /** The key differs from the recorded one: tells the user the connection was refused. */
    reportChangedHostKey(info: QaapHostKeyInfo, knownFingerprints: readonly string[]): Promise<void>;
    /** The key is revoked in a known_hosts file: tells the user the connection was refused. */
    reportRevokedHostKey(info: QaapHostKeyInfo): Promise<void>;
}

export interface QaapHostKeyVerdict {
    readonly accepted: boolean;
    /** Why the key was refused; also the text the connection error carries. */
    readonly reason?: string;
}

/**
 * Trust-on-first-use verification of SSH host keys against `~/.ssh/known_hosts`.
 *
 * - known key: accepted silently;
 * - unknown host: the fingerprint is shown and the key is saved only if the user accepts (and the connection is
 *   still open); with `StrictHostKeyChecking yes` it is refused without asking;
 * - changed key or revoked key: refused, with no way to accept it from here (as OpenSSH, the user edits known_hosts).
 */
@injectable()
export class QaapHostKeyVerifier {

    @inject(QaapKnownHosts)
    protected readonly knownHosts: QaapKnownHosts;

    async verify(target: QaapSshHostTarget, key: Buffer, prompt: QaapHostKeyPrompt, token?: CancellationToken): Promise<QaapHostKeyVerdict> {
        const keyType = qaapSshKeyBlobType(key);
        if (!keyType) {
            return { accepted: false, reason: 'The server sent a host key that could not be read.' };
        }
        const info: QaapHostKeyInfo = { target, keyType, fingerprint: qaapSshFingerprint(key) };
        let lookup: QaapKnownHostLookup;
        try {
            lookup = await this.knownHosts.lookup(target, key);
        } catch (error) {
            // known_hosts exists but cannot be read: refuse rather than treat the host as unknown.
            return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
        }
        switch (lookup.status) {
            case 'match':
                return { accepted: true };
            case 'revoked':
                await prompt.reportRevokedHostKey(info);
                return { accepted: false, reason: `The host key of ${target.host} is revoked in known_hosts (${info.fingerprint}).` };
            case 'changed':
                await prompt.reportChangedHostKey(info, lookup.knownFingerprints);
                return {
                    accepted: false,
                    reason: `REMOTE HOST IDENTIFICATION HAS CHANGED for ${target.host}: the ${keyType} key is ${info.fingerprint}, `
                        + `known_hosts has ${lookup.knownFingerprints.join(', ')}. Connection refused.`
                };
            case 'other-key-type':
            case 'unknown': {
                if (target.strictHostKeyChecking) {
                    return {
                        accepted: false,
                        reason: `No ${keyType} host key (${info.fingerprint}) is known for ${target.host} and StrictHostKeyChecking is set to yes. `
                            + 'Add the key to known_hosts (for example with `ssh-keyscan`, after checking the fingerprint) and connect again.'
                    };
                }
                const trusted = await prompt.confirmUnknownHost(info, lookup.status === 'other-key-type' ? lookup.knownKeyTypes : undefined, token);
                if (!trusted) {
                    return { accepted: false, reason: `Host key verification failed: ${target.host} (${info.fingerprint}) was not trusted.` };
                }
                if (token?.isCancellationRequested) {
                    // The connection closed while the user was deciding: nothing to trust any more, nothing to record.
                    return { accepted: false, reason: `The connection to ${target.host} closed before the host key was confirmed.` };
                }
                try {
                    await this.knownHosts.add(target, key);
                } catch (error) {
                    return { accepted: false, reason: `Could not save the host key to known_hosts: ${error instanceof Error ? error.message : String(error)}` };
                }
                return { accepted: true };
            }
        }
    }
}
