// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { QaapRemoteSshAddressClassifier } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-address-classifier';

/**
 * `deploy/qaap-tenant-egress/squid.conf` cannot be parsed here (the real check is `squid -k parse` in the image build),
 * so this spec reads it the way Squid does for `http_access`: first matching rule wins, `!` negates, a rule matches when
 * every ACL on it matches. It then replays the requests that matter to the SSH listener (port 3129) and to the HTTP one
 * (3128).
 */
describe('deploy/qaap-tenant-egress/squid.conf (SSH listener)', () => {
    const root = path.resolve(__dirname, '../../../..');
    const directory = path.join(root, 'deploy', 'qaap-tenant-egress');
    const conf = fs.readFileSync(path.join(directory, 'squid.conf'), 'utf8');
    const lines = conf.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));

    interface Rule { readonly action: 'allow' | 'deny'; readonly acls: readonly string[] }
    const rules: Rule[] = lines
        .filter(line => line.startsWith('http_access '))
        .map(line => {
            const [, action, ...acls] = line.split(/\s+/);
            return { action: action as 'allow' | 'deny', acls };
        });

    interface Probe {
        readonly listener: 'egress' | 'ssh';
        readonly method?: string;
        readonly port?: number;
        /** `none` = no Proxy-Authorization, `bad` = a wrong password, `good` = the tenant credential. */
        readonly auth?: 'none' | 'bad' | 'good';
        readonly host: string;
        /** What the host resolves to (for the `dst` ACLs). */
        readonly ips?: readonly string[];
        readonly registeredHosts?: readonly string[];
        readonly registeredIps?: readonly string[];
        /** The literal addresses of `ssh-platform-ips.txt`. */
        readonly platformIps?: readonly string[];
    }

    /**
     * `private_or_special_dst` read from the real file (continuation lines joined), so the spec cannot drift from it: a
     * `net.BlockList` of its CIDRs is what stands in for Squid's `dst` ACL.
     */
    const specialRanges = ((): net.BlockList => {
        const text = conf.replace(/\\\n/g, ' ');
        const line = text.split('\n').map(entry => entry.trim()).find(entry => entry.startsWith('acl private_or_special_dst dst '));
        expect(line, 'acl private_or_special_dst').to.not.equal(undefined);
        const list = new net.BlockList();
        for (const cidr of (line as string).split(/\s+/).slice(3)) {
            const [base, prefix] = cidr.split('/');
            list.addSubnet(base, Number(prefix), net.isIPv6(base) ? 'ipv6' : 'ipv4');
        }
        return list;
    })();
    const isSpecial = (ip: string): boolean => specialRanges.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

    const matches = (name: string, probe: Probe): boolean => {
        const ips = probe.ips ?? [];
        switch (name) {
            case 'ssh_listener': return probe.listener === 'ssh';
            case 'CONNECT': return (probe.method ?? 'CONNECT') === 'CONNECT';
            case 'ssh_port': return probe.port === 22;
            case 'ssh_auth': return probe.auth === 'good';
            case 'ssh_hosts': return (probe.registeredHosts ?? []).includes(probe.host);
            case 'ssh_ips': return ips.some(ip => (probe.registeredIps ?? []).includes(ip)) || (probe.registeredIps ?? []).includes(probe.host);
            case 'private_or_special_dst': return ips.some(isSpecial);
            case 'platform_dst': return ips.some(ip => (probe.platformIps ?? []).includes(ip));
            case 'to_localhost': return ips.some(ip => /^127\./.test(ip));
            case 'Safe_ports': return probe.port === 80 || probe.port === 443;
            case 'SSL_ports': return probe.port === 443;
            case 'allowed_domains': return probe.host === 'api.github.com';
            case 'tenant_domains': return false;
            case 'all': return true;
            default: throw new Error(`The spec does not model the ACL "${name}"`);
        }
    };

    const decide = (probe: Probe): 'allow' | 'deny' => {
        for (const rule of rules) {
            const hit = rule.acls.every(acl => acl.startsWith('!') ? !matches(acl.slice(1), probe) : matches(acl, probe));
            if (hit) {
                return rule.action;
            }
        }
        return 'deny';
    };

    const ssh = (overrides: Partial<Probe>): Probe => ({
        listener: 'ssh', method: 'CONNECT', port: 22, auth: 'good', host: 'build.example.com', ips: ['93.184.216.34'], registeredHosts: ['build.example.com'], ...overrides,
    });

    it('listens on 3128 (HTTP egress, unchanged) and 3129 (SSH), each with its own port name', () => {
        expect(lines).to.include('http_port 3128 name=egress');
        expect(lines).to.include('http_port 3129 name=ssh');
        expect(lines.filter(line => line.startsWith('http_port '))).to.have.length(2);
    });

    it('decides everything that arrives on 3129 before any rule of the HTTP listener, and ends that block with its own deny', () => {
        const firstGeneral = rules.findIndex(rule => !rule.acls.includes('ssh_listener'));
        expect(firstGeneral).to.be.greaterThan(0);
        const sshRules = rules.slice(0, firstGeneral);
        expect(sshRules.every(rule => rule.acls.includes('ssh_listener'))).to.equal(true);
        expect(sshRules[sshRules.length - 1]).to.deep.equal({ action: 'deny', acls: ['ssh_listener'] });
        // No rule after the block mentions an ssh_* ACL: the 3128 listener never gets SSH destinations.
        for (const rule of rules.slice(firstGeneral)) {
            expect(rule.acls.some(acl => acl.replace('!', '').startsWith('ssh_')), JSON.stringify(rule)).to.equal(false);
        }
    });

    it('allows CONNECT to port 22 of a registered host name with the tenant credential', () => {
        expect(decide(ssh({}))).to.equal('allow');
    });

    it('allows a registered literal public address', () => {
        expect(decide(ssh({ host: '93.184.216.34', registeredHosts: [], registeredIps: ['93.184.216.34'] }))).to.equal('allow');
    });

    it('denies without a credential or with a wrong one, even for a registered host', () => {
        expect(decide(ssh({ auth: 'none' }))).to.equal('deny');
        expect(decide(ssh({ auth: 'bad' }))).to.equal('deny');
    });

    it('denies hosts that are not registered, even with the credential', () => {
        expect(decide(ssh({ host: 'other.example.com' }))).to.equal('deny');
        expect(decide(ssh({ registeredHosts: [] }))).to.equal('deny');
        expect(decide(ssh({ host: '93.184.216.34', registeredHosts: [], registeredIps: [] }))).to.equal('deny');
    });

    it('denies any port other than 22 and any method other than CONNECT', () => {
        for (const port of [21, 23, 80, 443, 2222, 3128, 8080]) {
            expect(decide(ssh({ port })), `port ${port}`).to.equal('deny');
        }
        expect(decide(ssh({ method: 'GET' }))).to.equal('deny');
        expect(decide(ssh({ method: 'POST' }))).to.equal('deny');
    });

    it('denies a registered name that resolves to a private, loopback, link-local or metadata address (DNS rebinding)', () => {
        for (const ip of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.16.0.9', '192.168.1.1', '100.64.0.1', '192.0.0.8']) {
            expect(decide(ssh({ ips: ['93.184.216.34', ip] })), ip).to.equal('deny');
            expect(decide(ssh({ host: ip, registeredHosts: [], registeredIps: [ip], ips: [ip] })), `literal ${ip}`).to.equal('deny');
        }
    });

    it('denies a registered name that resolves to a platform address (DNS rebinding with an expired TTL), among other addresses too', () => {
        const platformIps = ['93.184.216.99', '2a00:1450::10'];
        expect(decide(ssh({ platformIps }))).to.equal('allow');
        expect(decide(ssh({ ips: ['93.184.216.99'], platformIps }))).to.equal('deny');
        expect(decide(ssh({ ips: ['93.184.216.34', '93.184.216.99'], platformIps }))).to.equal('deny');
        expect(decide(ssh({ ips: ['2a00:1450::10'], platformIps }))).to.equal('deny');
    });

    it('denies a registered public literal address that is also a platform address', () => {
        const probe = ssh({ host: '93.184.216.99', ips: ['93.184.216.99'], registeredHosts: [], registeredIps: ['93.184.216.99'], platformIps: ['93.184.216.99'] });
        expect(decide(probe)).to.equal('deny');
        expect(decide({ ...probe, platformIps: [] })).to.equal('allow');
    });

    it('refuses the platform before it allows anything, and only on the SSH listener', () => {
        const platformRule = rules.findIndex(rule => rule.acls.includes('platform_dst'));
        expect(rules[platformRule]).to.deep.equal({ action: 'deny', acls: ['ssh_listener', 'platform_dst'] });
        const firstAllow = rules.findIndex(rule => rule.action === 'allow');
        expect(platformRule).to.be.greaterThan(-1).and.lessThan(firstAllow);
        expect(rules.filter(rule => rule.acls.includes('platform_dst'))).to.have.length(1);
    });

    it('has no connection limit: Squid counts maxconn per client IP over every listener, 3128 included', () => {
        expect(conf.split('\n').filter(line => !line.trim().startsWith('#') && /maxconn/.test(line))).to.deep.equal([]);
        expect(rules.some(rule => rule.acls.some(acl => acl.includes('maxconn')))).to.equal(false);
    });

    it('does not reverse-resolve IP literals when matching the registered names', () => {
        expect(lines).to.include('acl ssh_hosts dstdomain -n "/etc/squid/tenant/ssh-hosts.txt"');
        // Every dstdomain ACL the SSH listener uses has the flag (the 3128 ACLs are not on that listener).
        for (const line of lines.filter(entry => /^acl ssh_\S+ dstdomain /.test(entry))) {
            expect(line, line).to.match(/ dstdomain -n /);
        }
    });

    it('denies the same special-purpose ranges as the TypeScript address classifier', () => {
        const classifier = new QaapRemoteSshAddressClassifier();
        const samples = [
            '0.0.0.1', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.0.0.8', '192.0.2.7', '192.88.99.1', '192.168.1.1',
            '198.18.0.1', '198.19.255.254', '198.51.100.7', '203.0.113.7', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
            '::', '::1', '64:ff9b::1.2.3.4', '2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:db8::1', '2002::1', '3fff::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1',
        ];
        for (const address of samples) {
            const verdict = classifier.classify(address);
            expect(verdict.kind, `${address} in the classifier`).to.equal('blocked');
            expect(isSpecial(address), `${address} in squid.conf`).to.equal(true);
        }
        // And what is public stays reachable, including the neighbours of the denied ranges.
        const publicAddresses = [
            '11.77.0.10', '93.184.216.34', '192.0.3.1', '198.51.101.1', '203.0.112.1', '203.0.114.1', '198.17.255.255', '198.20.0.1', '2606:4700::1111', '2a00:1450::10',
        ];
        for (const address of publicAddresses) {
            expect(classifier.classify(address).kind, `${address} in the classifier`).to.equal('public');
            expect(isSpecial(address), `${address} in squid.conf`).to.equal(false);
        }
    });

    it('lists every denied range once and only as a valid CIDR', () => {
        const text = conf.replace(/\\\n/g, ' ');
        const line = text.split('\n').map(entry => entry.trim()).find(entry => entry.startsWith('acl private_or_special_dst dst ')) as string;
        const cidrs = line.split(/\s+/).slice(3);
        expect(new Set(cidrs).size).to.equal(cidrs.length);
        for (const cidr of cidrs) {
            const [base, prefix] = cidr.split('/');
            expect(net.isIP(base), cidr).to.not.equal(0);
            expect(Number(prefix), cidr).to.be.within(0, net.isIPv6(base) ? 128 : 32);
            // Nothing that denies everything, or half the Internet, by accident.
            expect(Number(prefix), cidr).to.be.greaterThan(net.isIPv6(base) ? 6 : 3);
        }
    });

    it('does not let the HTTP listener (3128) reach SSH, with or without a credential', () => {
        const http = (overrides: Partial<Probe>): Probe => ({ listener: 'egress', method: 'CONNECT', port: 22, auth: 'good', host: 'build.example.com', ips: ['93.184.216.34'], registeredHosts: ['build.example.com'], ...overrides });
        expect(decide(http({}))).to.equal('deny');
        expect(decide(http({ port: 443 }))).to.equal('deny');
        expect(decide(http({ port: 443, host: 'api.github.com' }))).to.equal('allow');
    });

    it('authenticates with the htpasswd the control plane writes, through a short-lived helper', () => {
        expect(lines).to.include('auth_param basic program /usr/lib/squid/basic_ncsa_auth /etc/squid/tenant/ssh.htpasswd');
        expect(lines).to.include('acl ssh_auth proxy_auth REQUIRED');
        expect(lines.find(line => line.startsWith('auth_param basic credentialsttl'))).to.match(/credentialsttl [1-5] minutes?$/);
    });

    it('reads the SSH lists from the per-tenant read-only directory mount', () => {
        expect(lines).to.include('acl ssh_hosts dstdomain -n "/etc/squid/tenant/ssh-hosts.txt"');
        expect(lines).to.include('acl ssh_ips dst "/etc/squid/tenant/ssh-ips.txt"');
        expect(lines).to.include('acl platform_dst dst "/etc/squid/tenant/ssh-platform-ips.txt"');
        expect(lines).to.include('acl ssh_port port 22');
    });

    it('the image ships closed defaults for every file the config reads, and exposes 3129', () => {
        const dockerfile = fs.readFileSync(path.join(directory, 'Dockerfile'), 'utf8');
        for (const file of ['ssh-hosts.default.txt', 'ssh-ips.default.txt', 'ssh-platform-ips.default.txt', 'ssh.default.htpasswd']) {
            expect(fs.existsSync(path.join(directory, file)), file).to.equal(true);
            expect(dockerfile).to.contain(`COPY ${file} `);
        }
        expect(fs.readFileSync(path.join(directory, 'ssh-hosts.default.txt'), 'utf8')).to.equal('.invalid\n');
        expect(fs.readFileSync(path.join(directory, 'ssh-ips.default.txt'), 'utf8')).to.equal('192.0.0.1\n');
        expect(fs.readFileSync(path.join(directory, 'ssh-platform-ips.default.txt'), 'utf8')).to.equal('192.0.0.1\n');
        // The default platform file is closed by itself and still copied and made readable for the `proxy` user.
        expect(dockerfile).to.contain('/etc/squid/tenant/ssh-platform-ips.txt');
        expect(fs.readFileSync(path.join(directory, 'ssh.default.htpasswd'), 'utf8')).to.equal('');
        expect(dockerfile).to.match(/EXPOSE 3128 3129/);
        expect(dockerfile).to.contain('squid -k parse');
    });
});
