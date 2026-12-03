// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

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
        readonly concurrent?: number;
    }

    const PRIVATE = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^192\.0\.0\./];

    const matches = (name: string, probe: Probe): boolean => {
        const ips = probe.ips ?? [];
        switch (name) {
            case 'ssh_listener': return probe.listener === 'ssh';
            case 'CONNECT': return (probe.method ?? 'CONNECT') === 'CONNECT';
            case 'ssh_port': return probe.port === 22;
            case 'ssh_auth': return probe.auth === 'good';
            case 'ssh_maxconn': return (probe.concurrent ?? 0) > 10;
            case 'ssh_hosts': return (probe.registeredHosts ?? []).includes(probe.host);
            case 'ssh_ips': return ips.some(ip => (probe.registeredIps ?? []).includes(ip)) || (probe.registeredIps ?? []).includes(probe.host);
            case 'private_or_special_dst': return ips.some(ip => PRIVATE.some(pattern => pattern.test(ip)));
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

    it('denies the eleventh simultaneous tunnel', () => {
        expect(decide(ssh({ concurrent: 10 }))).to.equal('allow');
        expect(decide(ssh({ concurrent: 11 }))).to.equal('deny');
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
        expect(lines).to.include('acl ssh_hosts dstdomain "/etc/squid/tenant/ssh-hosts.txt"');
        expect(lines).to.include('acl ssh_ips dst "/etc/squid/tenant/ssh-ips.txt"');
        expect(lines).to.include('acl ssh_port port 22');
    });

    it('the image ships closed defaults for every file the config reads, and exposes 3129', () => {
        const dockerfile = fs.readFileSync(path.join(directory, 'Dockerfile'), 'utf8');
        for (const file of ['ssh-hosts.default.txt', 'ssh-ips.default.txt', 'ssh.default.htpasswd']) {
            expect(fs.existsSync(path.join(directory, file)), file).to.equal(true);
            expect(dockerfile).to.contain(`COPY ${file} `);
        }
        expect(fs.readFileSync(path.join(directory, 'ssh-hosts.default.txt'), 'utf8')).to.equal('.invalid\n');
        expect(fs.readFileSync(path.join(directory, 'ssh-ips.default.txt'), 'utf8')).to.equal('192.0.0.1\n');
        expect(fs.readFileSync(path.join(directory, 'ssh.default.htpasswd'), 'utf8')).to.equal('');
        expect(dockerfile).to.match(/EXPOSE 3128 3129/);
        expect(dockerfile).to.contain('squid -k parse');
    });
});
