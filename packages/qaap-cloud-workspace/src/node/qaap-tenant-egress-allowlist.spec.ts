// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QAAP_TENANT_EGRESS_MAX_HOSTS } from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';

describe('QaapTenantEgressAllowlist', function (): void {
    // Each test opens a fresh SQLite store (WAL, synchronous=FULL); the first fsyncs on a Windows runner can pass 2 s.
    this.timeout(15_000);
    const envKeys = ['QAAP_TENANT_EGRESS_DATA_ROOT', 'QAAP_TENANT_CONFIG_ROOT', 'QAAP_REPOS_ROOT', 'QAAP_SQLITE_STORE_PATH'] as const;
    const saved: Partial<Record<typeof envKeys[number], string>> = {};
    let dataRoot: string;
    let allowlist: QaapTenantEgressAllowlist;

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        delete process.env.QAAP_SQLITE_STORE_PATH;
        dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-egress-allowlist-'));
        process.env.QAAP_TENANT_EGRESS_DATA_ROOT = dataRoot;
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(dataRoot, 'users');
        process.env.QAAP_REPOS_ROOT = path.join(dataRoot, 'repos');
        allowlist = new QaapTenantEgressAllowlist();
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(dataRoot);
        fs.rmSync(dataRoot, { recursive: true, force: true });
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const domains = (login: string): string => fs.readFileSync(path.join(allowlist.directoryFor(login), 'domains.txt'), 'utf8');

    it('keeps a directory per tenant, named by a hash, outside the tenant data root', () => {
        const alice = allowlist.directoryFor('alice');
        expect(alice).to.equal(allowlist.directoryFor('ALICE'));
        expect(alice).not.to.equal(allowlist.directoryFor('bob'));
        expect(path.dirname(alice)).to.equal(path.join(dataRoot, 'egress'));
        expect(path.basename(alice)).to.match(/^[0-9a-f]{16}$/);
        for (const tenantRoot of [process.env.QAAP_TENANT_CONFIG_ROOT!, process.env.QAAP_REPOS_ROOT!]) {
            expect(path.relative(tenantRoot, alice).startsWith('..')).to.equal(true);
        }
    });

    it('refuses to materialize inside a tenant-writable root', async () => {
        process.env.QAAP_TENANT_EGRESS_DATA_ROOT = path.join(process.env.QAAP_TENANT_CONFIG_ROOT!, 'alice');
        let message = '';
        await new QaapTenantEgressAllowlist().materialize('alice').catch((error: Error) => { message = error.message; });
        expect(message).to.contain('outside every tenant-writable root');
        expect(fs.existsSync(process.env.QAAP_TENANT_CONFIG_ROOT!)).to.equal(false);
    });

    it('seeds a sentinel-only domains.txt and keeps the sentinel first on every rewrite', async () => {
        const directory = await allowlist.ensureDirectory('alice');
        expect(domains('alice')).to.equal('.invalid\n');
        allowlist.add('alice', 'b.example.com', 'mcp');
        allowlist.add('alice', 'a.example.com', 'manual');
        expect(await allowlist.materialize('alice')).to.equal(directory);
        expect(domains('alice')).to.equal('.invalid\na.example.com\nb.example.com\n');
        allowlist.remove('alice', 'a.example.com');
        allowlist.remove('alice', 'b.example.com');
        await allowlist.materialize('alice');
        // Never empty: removing the last host leaves the sentinel.
        expect(domains('alice')).to.equal('.invalid\n');
        // The directory is world-readable for Squid (an unprivileged user) and writable by the control plane only.
        // Windows has no POSIX permission bits (stat reports 0666 / 0777 there), so the modes are only checked elsewhere.
        if (process.platform !== 'win32') {
            expect(fs.statSync(directory).mode & 0o777).to.equal(0o755);
            expect(fs.statSync(path.join(directory, 'domains.txt')).mode & 0o777).to.equal(0o644);
        }
    });

    it('replaces the file by rename (new inode, no leftovers) so a directory mount sees whole files only', async () => {
        const directory = await allowlist.ensureDirectory('alice');
        const before = fs.statSync(path.join(directory, 'domains.txt')).ino;
        allowlist.add('alice', 'api.example.com', 'mcp');
        await allowlist.materialize('alice');
        expect(fs.statSync(path.join(directory, 'domains.txt')).ino).not.to.equal(before);
        // Only the seeded files (the SSH listener's lists and htpasswd are seeded closed), never a temporary file.
        expect(fs.readdirSync(directory).sort()).to.deep.equal(['domains.txt', 'ssh-hosts.txt', 'ssh-ips.txt', 'ssh-platform-ips.txt', 'ssh.htpasswd']);

        // Concurrent rewrites interleaved with reads: every read is a complete snapshot with the sentinel first.
        const writers = Array.from({ length: 12 }, (_, index) => {
            allowlist.add('alice', `host${index}.example.com`, 'manual');
            return allowlist.materialize('alice');
        });
        for (let read = 0; read < 50; read++) {
            const text = domains('alice');
            expect(text.startsWith('.invalid\n'), text).to.equal(true);
            expect(text.endsWith('\n'), text).to.equal(true);
        }
        await Promise.all(writers);
        // Only the seeded files (the SSH listener's lists and htpasswd are seeded closed), never a temporary file.
        expect(fs.readdirSync(directory).sort()).to.deep.equal(['domains.txt', 'ssh-hosts.txt', 'ssh-ips.txt', 'ssh-platform-ips.txt', 'ssh.htpasswd']);
        expect(domains('alice').split('\n').filter(Boolean)).to.have.length(1 + 1 + 12);
    });

    it('survives a new instance (persisted) and keeps tenants apart', async () => {
        allowlist.add('alice', 'a.example.com', 'mcp');
        allowlist.add('bob', 'b.example.com', 'mcp');
        const reopened = new QaapTenantEgressAllowlist();
        expect(reopened.list('alice').map(entry => entry.host)).to.deep.equal(['a.example.com']);
        expect(reopened.list('Bob').map(entry => entry.host)).to.deep.equal(['b.example.com']);
        await reopened.materialize('alice');
        await reopened.materialize('bob');
        expect(domains('alice')).not.to.contain('b.example.com');
        expect(domains('bob')).not.to.contain('a.example.com');
    });

    it('allows at most 32 hosts per tenant, idempotently, and frees a slot on remove', () => {
        for (let index = 0; index < QAAP_TENANT_EGRESS_MAX_HOSTS; index++) {
            expect(allowlist.add('alice', `h${index}.example.com`, 'manual').status).to.equal('added');
        }
        expect(allowlist.add('alice', 'one-too-many.example.com', 'manual').status).to.equal('limit');
        // An existing host is not a new one, even at the cap.
        expect(allowlist.add('alice', 'h0.example.com', 'manual').status).to.equal('exists');
        // The cap is per tenant.
        expect(allowlist.add('bob', 'one-too-many.example.com', 'manual').status).to.equal('added');
        expect(allowlist.remove('alice', 'h0.example.com')).to.equal(true);
        expect(allowlist.remove('alice', 'h0.example.com')).to.equal(false);
        expect(allowlist.add('alice', 'one-too-many.example.com', 'manual').status).to.equal('added');
        expect(allowlist.list('alice')).to.have.length(QAAP_TENANT_EGRESS_MAX_HOSTS);
    });
});
