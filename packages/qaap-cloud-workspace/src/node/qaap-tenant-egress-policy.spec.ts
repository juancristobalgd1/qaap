// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

describe('tenant egress proxy deployment policy', () => {
    const configRoot = path.resolve(__dirname, '../../../../deploy/qaap-tenant-egress');
    const allowedDomains = fs.readFileSync(path.join(configRoot, 'allowed-domains.txt'), 'utf8');
    const squidConfig = fs.readFileSync(path.join(configRoot, 'squid.conf'), 'utf8');
    const dockerfile = fs.readFileSync(path.join(configRoot, 'Dockerfile'), 'utf8');

    it('allows npm, GitHub, and supported model provider domains', () => {
        for (const domain of [
            '.npmjs.org', '.github.com', '.githubusercontent.com', '.openai.com', '.anthropic.com',
            '.googleapis.com', '.openrouter.ai', '.huggingface.co', '.nvidia.com', '.deepseek.com',
            '.groq.com', '.mistral.ai', '.pypi.org', '.supabase.co', '.opencode.ai', '.open-vsx.org',
        ]) {
            expect(allowedDomains.split(/\s+/)).to.include(domain);
        }
        expect(allowedDomains).not.to.include('example.com');
    });

    it('allows the agent sign-in hosts used by the product', () => {
        for (const domain of [
            '.chatgpt.com', '.claude.ai', '.claude.com', '.cursor.com', '.nousresearch.com', 'accounts.google.com',
        ]) {
            expect(allowedDomains.split(/\s+/)).to.include(domain);
        }
    });

    it('allows searching and downloading IDE extensions, the download host without its sibling subdomains', () => {
        const domains = allowedDomains.split(/\s+/);
        expect(domains).to.include.members(['.open-vsx.org', 'openvsx.eclipsecontent.org']);
        expect(domains).not.to.include('.eclipsecontent.org');
    });

    it('denies unlisted domains, unsafe ports, and private destination addresses', () => {
        expect(squidConfig).to.include('acl allowed_domains dstdomain "/etc/squid/allowed-domains.txt"');
        expect(squidConfig).to.include('http_access deny !Safe_ports');
        expect(squidConfig).to.include('http_access deny CONNECT !SSL_ports');
        expect(squidConfig).to.include('http_access deny to_localhost');
        expect(squidConfig).not.to.include('to_linklocal');
        expect(squidConfig).to.match(/acl private_or_special_dst dst [\s\S]*169\.254\.0\.0\/16/);
        expect(squidConfig).to.include('http_access deny private_or_special_dst');
        expect(squidConfig).to.include('http_access allow allowed_domains');
        expect(squidConfig).to.include('http_access deny all');
    });

    it('allows the owner\'s extra hosts only after the private-destination denies and before the final deny', () => {
        expect(squidConfig).to.include('acl tenant_domains dstdomain "/etc/squid/tenant/domains.txt"');
        const order = [
            'http_access deny !Safe_ports',
            'http_access deny CONNECT !SSL_ports',
            'http_access deny to_localhost',
            'http_access deny private_or_special_dst',
            'http_access allow allowed_domains',
            'http_access allow tenant_domains',
            'http_access deny all',
        ].map(rule => squidConfig.indexOf(rule));
        expect(order.every(index => index >= 0), 'every rule is present').to.equal(true);
        expect([...order].sort((a, b) => a - b)).to.deep.equal(order);
    });

    it('ships a sentinel-only default tenant list so a proxy without the per-tenant mount still parses', () => {
        // A Windows checkout may turn LF into CRLF; the image copy is LF (see .gitattributes), the content is what matters.
        const defaults = fs.readFileSync(path.join(configRoot, 'tenant-domains.default.txt'), 'utf8').replace(/\r\n/g, '\n');
        expect(defaults).to.equal('.invalid\n');
        expect(dockerfile).to.include('COPY tenant-domains.default.txt /etc/squid/tenant/domains.txt');
        // The parse check runs after the default exists, in the same image the mount shadows at runtime.
        expect(dockerfile.indexOf('/etc/squid/tenant/domains.txt')).to.be.lessThan(dockerfile.indexOf('RUN squid -k parse'));
    });

    it('runs Squid as its unprivileged package user', () => {
        expect(dockerfile).to.include('USER proxy');
        expect(dockerfile).to.include('COPY allowed-domains.txt /etc/squid/allowed-domains.txt');
        expect(dockerfile).to.include('RUN squid -k parse -f /etc/squid/squid.conf');
        expect(squidConfig).to.include('http_port 3128');
    });
});
