// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash, randomBytes } from 'node:crypto';
import { QaapRemoteSshHostKeyPin } from '../common/qaap-remote-ssh-protocol';

/** How long the user has to read the fingerprint and confirm it. */
export const QAAP_REMOTE_SSH_CONFIRM_TTL_MS = 5 * 60 * 1000;

interface TokenEntry {
    readonly owner: string;
    readonly hostId: string;
    readonly pin: QaapRemoteSshHostKeyPin;
    readonly expiresAt: number;
}

/**
 * One-use tokens that bind "Confirm this fingerprint" to a fingerprint the control plane SAW in a real connection.
 *
 * `issue` is called with the key a server presented during a test; the browser only ever gets the opaque token back and
 * can send nothing but that token to confirm. So no client-supplied value can pin a fingerprint: pinning means
 * "whatever the last test of this server saw, if you hold its token".
 * - single use: `consume` removes the token whether or not it matches;
 * - one live token per server: a new test replaces the previous one;
 * - bound to the owner and server, expires after 5 minutes, and lives only in the control plane's memory (a restart
 *   means testing again);
 * - stored as a SHA-256 digest, so a memory dump does not hold usable tokens.
 */
export class QaapRemoteSshConfirmationTokens {

    protected readonly byDigest = new Map<string, TokenEntry>();
    protected readonly bySlot = new Map<string, string>();

    constructor(protected readonly now: () => number = Date.now) { }

    issue(owner: string, hostId: string, pin: QaapRemoteSshHostKeyPin): { readonly token: string; readonly expiresInSeconds: number } {
        this.prune();
        const slot = `${owner}/${hostId}`;
        const previous = this.bySlot.get(slot);
        if (previous) {
            this.byDigest.delete(previous);
        }
        const token = randomBytes(32).toString('base64url');
        const digest = this.digest(token);
        this.byDigest.set(digest, { owner, hostId, pin, expiresAt: this.now() + QAAP_REMOTE_SSH_CONFIRM_TTL_MS });
        this.bySlot.set(slot, digest);
        return { token, expiresInSeconds: Math.floor(QAAP_REMOTE_SSH_CONFIRM_TTL_MS / 1000) };
    }

    /** The fingerprint the token was issued for, or `undefined` (unknown, used, expired, or issued for another server). */
    consume(owner: string, hostId: string, token: unknown): QaapRemoteSshHostKeyPin | undefined {
        if (typeof token !== 'string' || token.length < 16 || token.length > 128) {
            return undefined;
        }
        const digest = this.digest(token);
        const entry = this.byDigest.get(digest);
        if (!entry) {
            return undefined;
        }
        this.byDigest.delete(digest);
        if (this.bySlot.get(`${entry.owner}/${entry.hostId}`) === digest) {
            this.bySlot.delete(`${entry.owner}/${entry.hostId}`);
        }
        return entry.owner === owner && entry.hostId === hostId && entry.expiresAt > this.now() ? entry.pin : undefined;
    }

    /** Drops the live token of a server (it was removed, or its fingerprint was forgotten). */
    revoke(owner: string, hostId: string): void {
        const digest = this.bySlot.get(`${owner}/${hostId}`);
        if (digest) {
            this.byDigest.delete(digest);
            this.bySlot.delete(`${owner}/${hostId}`);
        }
    }

    protected prune(): void {
        const now = this.now();
        for (const [digest, entry] of this.byDigest) {
            if (entry.expiresAt <= now) {
                this.byDigest.delete(digest);
                this.bySlot.delete(`${entry.owner}/${entry.hostId}`);
            }
        }
    }

    protected digest(token: string): string {
        return createHash('sha256').update(token).digest('hex');
    }
}
