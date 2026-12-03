// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const MAX_AGE_MS = 30_000;
const MIN_SECRET_LENGTH = 32;
const LABEL = 'qaap-remote-ssh-tenant-request-v1';

/**
 * Signature of a control-plane → tenant-backend request (the internal authenticated channel between the two).
 *
 * `HMAC-SHA256(subkey, login | issuedAt | nonce | SHA-256(body))`, where `subkey` is derived from the tenant-scoped
 * secret. Binding the body digest means a captured header cannot be reused with another body (another host, another
 * key); the timestamp bounds replay to 30 s and {@link QaapRemoteSshReplayGuard} closes that window. A process inside
 * the tenant (the agent) never sees the secret, so it can neither sign nor replay.
 */
export namespace QaapRemoteSshTenantRequest {

    function mac(tenantLogin: string, issuedAt: number, nonce: string, body: Buffer, secret: string): string {
        const subkey = createHmac('sha256', secret).update(LABEL).digest();
        const digest = createHash('sha256').update(body).digest('hex');
        return createHmac('sha256', subkey)
            .update(`${tenantLogin.trim().toLowerCase()}\u0000${issuedAt}\u0000${nonce}\u0000${digest}`)
            .digest('base64url');
    }

    function bodyBuffer(body: Buffer | string): Buffer {
        return Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    }

    /** `<issuedAt>.<nonce>.<mac>`. */
    export function sign(tenantLogin: string, secret: string, body: Buffer | string, now = Date.now(), nonce = randomBytes(16).toString('base64url')): string {
        if (!secret || secret.trim().length < MIN_SECRET_LENGTH) {
            throw new Error('Tenant requests require a secret of at least 32 characters.');
        }
        return `${now}.${nonce}.${mac(tenantLogin, now, nonce, bodyBuffer(body), secret)}`;
    }

    interface Parsed {
        readonly issuedAt: number;
        readonly nonce: string;
        readonly mac: string;
    }

    export function parse(header: string | undefined): Parsed | undefined {
        const match = /^(\d{1,16})\.([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{43})$/.exec(header ?? '');
        return match ? { issuedAt: Number(match[1]), nonce: match[2], mac: match[3] } : undefined;
    }

    /** Verifies a header against the exact body that arrived. Never throws on hostile input. */
    export function verify(header: string | undefined, secret: string | undefined, tenantLogin: string | undefined, body: Buffer | string, now = Date.now()): boolean {
        if (!header || !secret || secret.trim().length < MIN_SECRET_LENGTH || !tenantLogin?.trim()) {
            return false;
        }
        const parsed = parse(header);
        if (!parsed || !Number.isSafeInteger(parsed.issuedAt) || Math.abs(now - parsed.issuedAt) > MAX_AGE_MS) {
            return false;
        }
        const expected = Buffer.from(mac(tenantLogin, parsed.issuedAt, parsed.nonce, bodyBuffer(body), secret));
        const actual = Buffer.from(parsed.mac);
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    }
}

/** Remembers the nonces seen inside the validity window, so a verified request cannot be played twice. */
export class QaapRemoteSshReplayGuard {

    protected readonly seen = new Map<string, number>();

    /** `true` the first time a nonce is accepted inside the window. */
    accept(nonce: string, now = Date.now()): boolean {
        for (const [known, at] of this.seen) {
            if (now - at > MAX_AGE_MS * 2) {
                this.seen.delete(known);
            }
        }
        if (this.seen.has(nonce)) {
            return false;
        }
        this.seen.set(nonce, now);
        return true;
    }
}
