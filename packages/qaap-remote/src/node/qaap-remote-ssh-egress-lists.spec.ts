// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshEgressLists } from './qaap-remote-ssh-egress-lists';
import { QaapRemoteSshProxyCredential } from './qaap-remote-ssh-proxy-credential';

describe('QaapRemoteSshEgressLists', () => {
    const lists = new QaapRemoteSshEgressLists();

    it('always starts both files with a sentinel, so Squid never reads an empty ACL file', () => {
        expect(lists.render([])).to.deep.equal({ hosts: '.invalid\n', ips: '192.0.0.1\n' });
    });

    it('splits names and literal addresses, lower-cases, de-duplicates and sorts', () => {
        const rendered = lists.render([{ host: 'B.Example.com' }, { host: '93.184.216.34' }, { host: 'a.example.com' }, { host: 'b.example.com' }, { host: '2606:4700::1111' }]);
        expect(rendered.hosts).to.equal('.invalid\na.example.com\nb.example.com\n');
        expect(rendered.ips).to.equal('192.0.0.1\n2606:4700::1111\n93.184.216.34\n');
    });

    it('refuses anything that could smuggle another ACL entry into a line', () => {
        for (const host of ['a.example.com\nevil.com', 'a b.example.com', '#x.example.com', '.example.com', 'a.example.com # c', '', '*.example.com', 'a/b']) {
            expect(() => lists.render([{ host }]), JSON.stringify(host)).to.throw(/not safe/);
        }
        expect(() => lists.render([{ host: undefined as never }])).to.throw(/not safe/);
    });
});

describe('QaapRemoteSshProxyCredential', () => {
    const secret = 'tenant-secret-'.padEnd(48, 'x');

    it('is derived, stable per tenant secret and different for another one', () => {
        const first = QaapRemoteSshProxyCredential.derive(secret);
        expect(first.username).to.equal('qaap-ssh');
        expect(first.password).to.match(/^[0-9a-f]{64}$/);
        expect(QaapRemoteSshProxyCredential.derive(secret)).to.deep.equal(first);
        expect(QaapRemoteSshProxyCredential.derive(`${secret}!`).password).to.not.equal(first.password);
    });

    it('does not contain the tenant secret, in the password or in the htpasswd line', () => {
        const credential = QaapRemoteSshProxyCredential.derive(secret);
        expect(credential.password).to.not.contain(secret);
        const line = QaapRemoteSshProxyCredential.htpasswdLine(credential);
        expect(line).to.match(/^qaap-ssh:\{SHA\}[A-Za-z0-9+/]{27}=$/);
        expect(line).to.not.contain(credential.password);
        expect(line).to.not.contain(secret);
    });

    it('refuses a missing or short secret', () => {
        expect(() => QaapRemoteSshProxyCredential.derive(undefined)).to.throw();
        expect(() => QaapRemoteSshProxyCredential.derive('short')).to.throw();
    });

    it('builds the Proxy-Authorization header', () => {
        const credential = QaapRemoteSshProxyCredential.derive(secret);
        const header = QaapRemoteSshProxyCredential.basicAuthorization(credential);
        expect(Buffer.from(header.replace('Basic ', ''), 'base64').toString('utf8')).to.equal(`qaap-ssh:${credential.password}`);
    });
});
