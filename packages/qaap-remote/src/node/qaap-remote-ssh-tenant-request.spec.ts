// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshReplayGuard, QaapRemoteSshTenantRequest } from './qaap-remote-ssh-tenant-request';

describe('QaapRemoteSshTenantRequest', () => {
    const secret = 'tenant-secret-'.padEnd(48, 'x');
    const body = JSON.stringify({ owner: 'alice', hostId: 'h', privateKey: 'KEY' });
    const now = 1_700_000_000_000;

    it('verifies the exact body for the exact tenant', () => {
        const header = QaapRemoteSshTenantRequest.sign('Alice', secret, body, now);
        expect(QaapRemoteSshTenantRequest.verify(header, secret, 'alice', body, now + 1_000)).to.equal(true);
    });

    it('rejects another body, another tenant, another secret, a stale or future header and junk', () => {
        const header = QaapRemoteSshTenantRequest.sign('alice', secret, body, now);
        expect(QaapRemoteSshTenantRequest.verify(header, secret, 'alice', `${body} `, now)).to.equal(false);
        expect(QaapRemoteSshTenantRequest.verify(header, secret, 'bob', body, now)).to.equal(false);
        expect(QaapRemoteSshTenantRequest.verify(header, `${secret}!`, 'alice', body, now)).to.equal(false);
        expect(QaapRemoteSshTenantRequest.verify(header, secret, 'alice', body, now + 31_000)).to.equal(false);
        expect(QaapRemoteSshTenantRequest.verify(header, secret, 'alice', body, now - 31_000)).to.equal(false);
        for (const junk of [undefined, '', 'a.b.c', `${now}.short.${'A'.repeat(43)}`, header.slice(0, -1)]) {
            expect(QaapRemoteSshTenantRequest.verify(junk, secret, 'alice', body, now)).to.equal(false);
        }
        expect(QaapRemoteSshTenantRequest.verify(header, undefined, 'alice', body, now)).to.equal(false);
        expect(QaapRemoteSshTenantRequest.verify(header, secret, undefined, body, now)).to.equal(false);
    });

    it('refuses to sign with a short secret', () => {
        expect(() => QaapRemoteSshTenantRequest.sign('alice', 'short', body)).to.throw();
    });

    it('does not embed the body or the secret in the header', () => {
        const header = QaapRemoteSshTenantRequest.sign('alice', secret, body, now);
        expect(header).to.not.contain('KEY');
        expect(header).to.not.contain(secret);
    });

    it('the replay guard accepts a nonce once inside the window', () => {
        const guard = new QaapRemoteSshReplayGuard();
        expect(guard.accept('n1', now)).to.equal(true);
        expect(guard.accept('n1', now + 1_000)).to.equal(false);
        expect(guard.accept('n2', now + 1_000)).to.equal(true);
        expect(guard.accept('n1', now + 120_000)).to.equal(true);
    });
});
