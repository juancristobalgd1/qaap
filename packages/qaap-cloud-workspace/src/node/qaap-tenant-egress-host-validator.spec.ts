// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTenantEgressHostValidator } from './qaap-tenant-egress-host-validator';

describe('QaapTenantEgressHostValidator', () => {
    const validator = new QaapTenantEgressHostValidator();
    let savedPublicHost: string | undefined;

    beforeEach(() => {
        savedPublicHost = process.env.QAAP_PUBLIC_HOST;
        delete process.env.QAAP_PUBLIC_HOST;
    });

    afterEach(() => {
        if (savedPublicHost === undefined) {
            delete process.env.QAAP_PUBLIC_HOST;
        } else {
            process.env.QAAP_PUBLIC_HOST = savedPublicHost;
        }
    });

    const reject = (raw: unknown, code: string): void => {
        const verdict = validator.validate(raw);
        expect(verdict.ok, String(raw)).to.equal(false);
        expect(verdict.ok ? undefined : verdict.code, String(raw)).to.equal(code);
    };

    it('accepts an exact host, lower-cased', () => {
        expect(validator.validate('mcp.api.wajo.ai')).to.deep.equal({ ok: true, host: 'mcp.api.wajo.ai' });
        expect(validator.validate('  MCP.Api.Wajo.AI  ')).to.deep.equal({ ok: true, host: 'mcp.api.wajo.ai' });
        // A trailing root dot is the same host.
        expect(validator.validate('example.com.')).to.deep.equal({ ok: true, host: 'example.com' });
    });

    it('converts internationalized names to punycode', () => {
        expect(validator.validate('bücher.example')).to.deep.equal({ ok: true, host: 'xn--bcher-kva.example' });
        expect(validator.validate('XN--BCHER-KVA.example')).to.deep.equal({ ok: true, host: 'xn--bcher-kva.example' });
    });

    it('rejects empty and non-string input', () => {
        // eslint-disable-next-line no-null/no-null
        for (const raw of [undefined, null, 42, {}, '', '   ']) {
            reject(raw, 'empty');
        }
    });

    it('rejects wildcards and subdomain patterns', () => {
        for (const raw of ['*.example.com', 'api.*.example.com', '.example.com', '*']) {
            reject(raw, 'wildcard');
        }
    });

    it('rejects IP literals in every spelling', () => {
        for (const raw of ['127.0.0.1', '8.8.8.8', '10.0.0.5', '169.254.169.254', '::1', '[::1]', '2001:db8::1', 'fe80::1', '2130706433', '0x7f.1', '0177.0.0.1', '1.2.3']) {
            reject(raw, 'ip-literal');
        }
    });

    it('rejects single-label names', () => {
        for (const raw of ['intranet', 'db', 'metadata', 'localhost']) {
            reject(raw, 'single-label');
        }
    });

    it('rejects localhost and private-network suffixes', () => {
        for (const raw of ['app.localhost', 'printer.local', 'db.internal', 'x.lan', 'router.home', 'x.corp', 'x.localdomain', 'sentinel.invalid']) {
            reject(raw, 'internal');
        }
    });

    it('rejects qaaq.dev and every subdomain, and the configured public host', () => {
        for (const raw of ['qaaq.dev', 'api.qaaq.dev', 'a.b.qaaq.dev', 'QAAQ.DEV']) {
            reject(raw, 'product-domain');
        }
        expect(validator.validate('notqaaq.dev')).to.deep.equal({ ok: true, host: 'notqaaq.dev' });
        expect(validator.validate('qaaq.dev.evil.example')).to.deep.equal({ ok: true, host: 'qaaq.dev.evil.example' });
        process.env.QAAP_PUBLIC_HOST = 'https://qaap.example.org:8443/';
        reject('qaap.example.org', 'product-domain');
        reject('staging.qaap.example.org', 'product-domain');
        expect(validator.validate('example.org')).to.deep.equal({ ok: true, host: 'example.org' });
        process.env.QAAP_PUBLIC_HOST = '1.2.3.4.sslip.io';
        reject('1.2.3.4.sslip.io', 'product-domain');
    });

    it('rejects names longer than 253 characters and labels longer than 63', () => {
        const label = 'a'.repeat(60);
        reject(`${label}.${label}.${label}.${label}.${label}.com`, 'too-long');
        reject(`${'a'.repeat(64)}.example.com`, 'not-a-host');
        expect(validator.validate(`${'a'.repeat(63)}.example.com`).ok).to.equal(true);
    });

    it('rejects anything that is not a bare host name', () => {
        for (const raw of ['https://example.com', 'example.com/path', 'example.com:8443', 'user@example.com', 'example.com?x=1', 'a b.example.com',
            'exa\u0000mple.com', 'example.com\nevil.com', 'a..example.com', '-bad.example.com', 'bad-.example.com', 'ex%41mple.com']) {
            reject(raw, 'not-a-host');
        }
    });
});
