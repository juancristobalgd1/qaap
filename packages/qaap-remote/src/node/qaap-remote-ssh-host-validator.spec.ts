// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshHostValidator, QaapRemoteSshHostRejection } from './qaap-remote-ssh-host-validator';

describe('QaapRemoteSshHostValidator', () => {
    const originalPublicHost = process.env.QAAP_PUBLIC_HOST;
    let validator: QaapRemoteSshHostValidator;

    beforeEach(() => {
        delete process.env.QAAP_PUBLIC_HOST;
        validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier: new QaapRemoteSshAddressClassifier() });
    });

    afterEach(() => {
        if (originalPublicHost === undefined) {
            delete process.env.QAAP_PUBLIC_HOST;
        } else {
            process.env.QAAP_PUBLIC_HOST = originalPublicHost;
        }
    });

    const accepted = (input: unknown): { host: string; kind: string } => {
        const verdict = validator.validate(input);
        if (!verdict.ok) {
            throw new Error(`expected ${String(input)} to be accepted, got ${verdict.code}: ${verdict.message}`);
        }
        return { host: verdict.host, kind: verdict.kind };
    };
    const rejectedAs = (input: unknown): QaapRemoteSshHostRejection => {
        const verdict = validator.validate(input);
        if (verdict.ok) {
            throw new Error(`expected ${String(input)} to be rejected, got ${verdict.host}`);
        }
        return verdict.code;
    };

    describe('accepts', () => {
        it('a public host name, lower-cased and without a trailing dot', () => {
            expect(accepted('Server.Example.com.')).to.deep.equal({ host: 'server.example.com', kind: 'name' });
            expect(accepted('  vps-1.my-company.io ')).to.deep.equal({ host: 'vps-1.my-company.io', kind: 'name' });
        });

        it('an internationalized name as punycode', () => {
            expect(accepted('bücher.example.org').host).to.equal('xn--bcher-kva.example.org');
        });

        it('public IPv4 literals', () => {
            expect(accepted('203.0.114.7')).to.deep.equal({ host: '203.0.114.7', kind: 'ip' });
            expect(accepted('8.8.8.8').host).to.equal('8.8.8.8');
            expect(accepted('1.1.1.1').host).to.equal('1.1.1.1');
            // The edges of the neighbouring blocked ranges are still public.
            expect(accepted('172.15.255.255').kind).to.equal('ip');
            expect(accepted('172.32.0.1').kind).to.equal('ip');
            expect(accepted('100.63.255.255').kind).to.equal('ip');
            expect(accepted('100.128.0.1').kind).to.equal('ip');
            expect(accepted('169.253.1.1').kind).to.equal('ip');
        });

        it('public IPv6 literals, bare or in brackets, in canonical form', () => {
            expect(accepted('2606:4700:4700::1111')).to.deep.equal({ host: '2606:4700:4700::1111', kind: 'ip' });
            expect(accepted('[2606:4700:4700::1111]').host).to.equal('2606:4700:4700::1111');
            expect(accepted('2606:4700:4700:0:0:0:0:1111').host).to.equal('2606:4700:4700::1111');
            expect(accepted('2A00:1450:4001:81B::200E').host).to.equal('2a00:1450:4001:81b::200e');
        });
    });

    describe('rejects what is not a host', () => {
        for (const [input, code] of [
            [undefined, 'empty'],
            [42, 'empty'],
            ['', 'empty'],
            ['   ', 'empty'],
            ['*.example.com', 'wildcard'],
            ['.example.com', 'wildcard'],
            ['user@example.com', 'not-a-host'],
            ['example.com:22', 'not-a-host'],
            ['example.com/path', 'not-a-host'],
            ['ssh://example.com', 'not-a-host'],
            ['example .com', 'not-a-host'],
            ['example.com\n', 'not-a-host'],
            ['exa\u0000mple.com', 'not-a-host'],
            ['example.com%2f', 'not-a-host'],
            ['-bad.example.com', 'not-a-host'],
            ['bad-.example.com', 'not-a-host'],
            ['under_score.example.com', 'not-a-host'],
            ['a..example.com', 'not-a-host'],
            ['single', 'single-label'],
        ] as Array<[unknown, QaapRemoteSshHostRejection]>) {
            it(`${JSON.stringify(input)} → ${code}`, () => {
                // A trailing newline is trimmed away: that input is a plain valid host name.
                if (input === 'example.com\n') {
                    expect(accepted(input).host).to.equal('example.com');
                    return;
                }
                expect(rejectedAs(input)).to.equal(code);
            });
        }

        it('a name that is too long', () => {
            expect(rejectedAs(`${'a'.repeat(64)}.example.com`)).to.equal('not-a-host');
            expect(rejectedAs(`${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.com`)).to.equal('too-long');
            expect(rejectedAs('x'.repeat(600))).to.equal('too-long');
        });
    });

    describe('rejects names that are ours or private', () => {
        for (const host of [
            'localhost', 'LOCALHOST', 'localhost.', 'app.localhost', 'printer.local', 'nas.LOCAL', 'db.internal', 'metadata.google.internal',
            'router.lan', 'x.home', 'x.corp', 'x.intranet', 'x.localdomain', 'x.invalid', 'x.test', 'x.example', '1.0.0.127.in-addr.arpa',
        ]) {
            it(`${host} → internal`, () => expect(rejectedAs(host)).to.equal('internal'));
        }

        for (const host of ['qaaq.dev', 'QAAQ.DEV', 'qaaq.dev.', 'a.b.qaaq.dev', 'preview.qaaq.dev']) {
            it(`${host} → product-domain`, () => expect(rejectedAs(host)).to.equal('product-domain'));
        }

        it('also refuses QAAP_PUBLIC_HOST, however it is written, and its subdomains', () => {
            for (const configured of ['staging.example.org', 'https://staging.example.org', 'https://staging.example.org:8443/x?y#z', 'STAGING.EXAMPLE.ORG:3000']) {
                process.env.QAAP_PUBLIC_HOST = configured;
                expect(rejectedAs('staging.example.org'), configured).to.equal('product-domain');
                expect(rejectedAs('api.staging.example.org'), configured).to.equal('product-domain');
                expect(accepted('example.org').kind, configured).to.equal('name');
            }
        });

        it('refuses the platform IP when QAAP_PUBLIC_HOST is an address', () => {
            process.env.QAAP_PUBLIC_HOST = 'http://198.51.101.5:3000';
            expect(rejectedAs('198.51.101.5')).to.equal('product-domain');
            expect(accepted('198.51.101.6').kind).to.equal('ip');
        });

        it('refuses names of wildcard DNS services (they spell an address as a name)', () => {
            for (const host of ['10.0.0.1.nip.io', '169.254.169.254.sslip.io', 'a.xip.io', 'foo.traefik.me', 'localtest.me', 'x.lvh.me', 'nip.io']) {
                expect(rejectedAs(host), host).to.equal('wildcard-dns');
            }
        });
    });

    describe('rejects blocked addresses', () => {
        for (const address of [
            '127.0.0.1', '127.255.255.254', '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1',
            '169.254.169.254', '169.254.0.1', '100.64.0.1', '100.127.255.255', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.19.255.255',
            '198.51.100.9', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
        ]) {
            it(`${address} → blocked-address`, () => expect(rejectedAs(address)).to.equal('blocked-address'));
        }

        for (const address of [
            '::1', '[::1]', '::', '[::]', '0:0:0:0:0:0:0:1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', '[fe80::1]', 'ff02::1',
            '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:8.8.8.8', '[::ffff:192.168.0.1]',
            '64:ff9b::7f00:1', '64:ff9b::8.8.8.8', '2001:db8::1', '2001::1', '2002:7f00:1::1', '3fff::1', '2001:10::1',
            'fd00:ec2::254', '::127.0.0.1', '1::1', 'fe80:0:0:0:0:0:0:1',
        ]) {
            it(`${address} → blocked-address`, () => expect(rejectedAs(address)).to.equal('blocked-address'));
        }
    });

    describe('rejects every non-canonical spelling of an address (bypass attempts)', () => {
        for (const spelling of [
            '2130706433', // 127.0.0.1 as a decimal integer
            '0x7f000001', // hex integer
            '0x7f.0.0.1', '0x7f.1', '0X7F.0X0.0.1',
            '017700000001', // octal integer
            '0177.0.0.1', '0177.0000.0000.0001', '0300.0250.0.1', // octal octets (192.168.0.1)
            '127.1', '127.0.1', '10.1', '1.2.3', '0', '00', '0.0', // short forms
            '8.8.8.08', '08.8.8.8', '008.8.8.8', '1.2.3.04', // leading zeros
            '1.2.3.4.5', '256.1.1.1', '1.1.1.256', '999.1.1.1', // out of range / too many parts
            '3232235777', // 192.168.1.1 as an integer
            '4294967295',
            '0x', '0x.0.0.1',
            'fe80::1%25eth0', 'fe80::1%eth0', '::1%lo',
            '[127.0.0.1]', // brackets belong to IPv6 only
        ]) {
            it(`${spelling} → refused`, () => {
                const code = rejectedAs(spelling);
                expect(['invalid-address', 'blocked-address', 'not-a-host']).to.include(code);
            });
        }

        it('refuses full-width digits and ideographic dots, which the URL parser folds into an address', () => {
            expect(rejectedAs('１２７．０．０．１')).to.equal('invalid-address');
            expect(rejectedAs('127。0。0。1')).to.equal('invalid-address');
            expect(rejectedAs('１２７.０.０.１')).to.equal('invalid-address');
        });

        it('refuses names whose last label is numeric or hex, the shape of obfuscated addresses', () => {
            // The URL parser itself gives up on such names (it takes them for addresses), so either code is a refusal.
            expect(['invalid-address', 'not-a-host']).to.include(rejectedAs('foo.bar.123'));
            expect(['invalid-address', 'not-a-host']).to.include(rejectedAs('example.0x7f'));
        });

        it('never accepts anything whose canonical form differs from the input as an address', () => {
            for (const input of ['2606:4700:4700::1111', '8.8.8.8', 'example.com']) {
                expect(accepted(input).host).to.equal(input);
            }
        });
    });
});
