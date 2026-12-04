// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_REMOTE_SSH_CONFIRM_TTL_MS, QaapRemoteSshConfirmationTokens } from './qaap-remote-ssh-confirmation-tokens';
import { QaapRemoteSshCircuitBreaker, QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS } from './qaap-remote-ssh-circuit-breaker';

describe('QaapRemoteSshConfirmationTokens', () => {
    const pin = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:abc' };
    const HOST = '11111111-2222-4333-8444-555555555555';
    const OTHER = '22222222-2222-4333-8444-555555555555';
    let now: number;
    let tokens: QaapRemoteSshConfirmationTokens;

    beforeEach(() => {
        now = 1_000_000;
        tokens = new QaapRemoteSshConfirmationTokens(() => now);
    });

    it('is single use: the pin comes back once', () => {
        const { token } = tokens.issue('alice', HOST, pin);
        expect(tokens.consume('alice', HOST, token)).to.deep.equal(pin);
        expect(tokens.consume('alice', HOST, token)).to.equal(undefined);
    });

    it('is bound to the owner and the server, and a wrong holder burns it', () => {
        const { token } = tokens.issue('alice', HOST, pin);
        expect(tokens.consume('bob', HOST, token)).to.equal(undefined);
        expect(tokens.consume('alice', HOST, token)).to.equal(undefined);
        const second = tokens.issue('alice', HOST, pin).token;
        expect(tokens.consume('alice', OTHER, second)).to.equal(undefined);
    });

    it('expires after 5 minutes', () => {
        const { token, expiresInSeconds } = tokens.issue('alice', HOST, pin);
        expect(expiresInSeconds).to.equal(300);
        now += QAAP_REMOTE_SSH_CONFIRM_TTL_MS + 1;
        expect(tokens.consume('alice', HOST, token)).to.equal(undefined);
    });

    it('keeps one live token per server: a newer one replaces the older', () => {
        const older = tokens.issue('alice', HOST, pin).token;
        const newer = tokens.issue('alice', HOST, { ...pin, fingerprint: 'SHA256:def' }).token;
        expect(tokens.consume('alice', HOST, older)).to.equal(undefined);
        expect(tokens.consume('alice', HOST, newer)).to.deep.include({ fingerprint: 'SHA256:def' });
    });

    it('can be revoked, and ignores anything that is not a plausible token', () => {
        const { token } = tokens.issue('alice', HOST, pin);
        tokens.revoke('alice', HOST);
        expect(tokens.consume('alice', HOST, token)).to.equal(undefined);
        for (const junk of [undefined, null, 5, {}, '', 'short', 'x'.repeat(500)]) {
            expect(tokens.consume('alice', HOST, junk)).to.equal(undefined);
        }
    });

    it('issues unpredictable tokens', () => {
        const seen = new Set<string>();
        for (let index = 0; index < 50; index++) {
            seen.add(tokens.issue('alice', `${index}`.padStart(8, '0') + HOST.slice(8), pin).token);
        }
        expect(seen.size).to.equal(50);
        for (const token of seen) {
            expect(token).to.match(/^[A-Za-z0-9_-]{43}$/);
        }
    });
});

describe('QaapRemoteSshCircuitBreaker', () => {
    let now: number;
    let breaker: QaapRemoteSshCircuitBreaker;

    beforeEach(() => {
        now = 10_000_000;
        breaker = new QaapRemoteSshCircuitBreaker(() => now);
    });

    it('opens after 5 failures within an hour and tells when it closes', () => {
        for (let index = 0; index < 4; index++) {
            breaker.recordFailure('a/x');
            now += 1_000;
        }
        expect(breaker.retryAfterSeconds('a/x')).to.equal(undefined);
        breaker.recordFailure('a/x');
        const wait = breaker.retryAfterSeconds('a/x');
        expect(wait).to.be.within(3590, 3600);
        now += QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS;
        expect(breaker.retryAfterSeconds('a/x')).to.equal(undefined);
    });

    it('is per server, closed by a success and by a reset', () => {
        for (let index = 0; index < 5; index++) {
            breaker.recordFailure('a/x');
        }
        expect(breaker.retryAfterSeconds('a/y')).to.equal(undefined);
        breaker.recordSuccess('a/x');
        expect(breaker.retryAfterSeconds('a/x')).to.equal(undefined);
        for (let index = 0; index < 5; index++) {
            breaker.recordFailure('a/x');
        }
        breaker.reset('a/x');
        expect(breaker.retryAfterSeconds('a/x')).to.equal(undefined);
    });

    it('forgets failures older than an hour', () => {
        for (let index = 0; index < 4; index++) {
            breaker.recordFailure('a/x');
        }
        now += QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS + 1;
        breaker.recordFailure('a/x');
        expect(breaker.retryAfterSeconds('a/x')).to.equal(undefined);
    });
});
