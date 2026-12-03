// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapRemoteSshEgressLists } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-egress-lists';
import { QaapRemoteSshProxyCredential } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-proxy-credential';
import { QaapRemoteSshEgressWriter } from './qaap-remote-ssh-egress-writer';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';

describe('QaapRemoteSshEgressWriter', function (): void {
    this.timeout(15_000);
    const envKeys = ['QAAP_TENANT_EGRESS_DATA_ROOT', 'QAAP_TENANT_CONFIG_ROOT', 'QAAP_REPOS_ROOT', 'QAAP_SQLITE_STORE_PATH'] as const;
    const saved: Partial<Record<typeof envKeys[number], string>> = {};
    const TENANT_SECRET = 'tenant-backend-secret-'.padEnd(64, 'z');
    let dataRoot: string;
    let allowlist: QaapTenantEgressAllowlist;
    let writer: QaapRemoteSshEgressWriter;
    let signalled: string[];
    let signalFails: boolean;

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        delete process.env.QAAP_SQLITE_STORE_PATH;
        dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ssh-egress-'));
        process.env.QAAP_TENANT_EGRESS_DATA_ROOT = dataRoot;
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(dataRoot, 'users');
        process.env.QAAP_REPOS_ROOT = path.join(dataRoot, 'repos');
        allowlist = new QaapTenantEgressAllowlist();
        signalled = [];
        signalFails = false;
        writer = new QaapRemoteSshEgressWriter();
        Object.assign(writer, {
            allowlist,
            lists: new QaapRemoteSshEgressLists(),
            docker: {
                getTenantBackendAssertionSecret: (login: string) => `${login.toLowerCase()}:${TENANT_SECRET}`,
                reloadTenantEgressProxy: async (login: string) => {
                    if (signalFails) {
                        throw new Error('docker is down');
                    }
                    signalled.push(login);
                    return true;
                },
            },
        });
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

    const read = (login: string, name: string): string => fs.readFileSync(path.join(allowlist.directoryFor(login), name), 'utf8');

    it('seeds a closed SSH listener: sentinel-only lists and an htpasswd with nobody in it', async () => {
        const directory = await allowlist.ensureDirectory('alice');
        expect(fs.readFileSync(path.join(directory, 'domains.txt'), 'utf8')).to.equal('.invalid\n');
        expect(fs.readFileSync(path.join(directory, 'ssh-hosts.txt'), 'utf8')).to.equal('.invalid\n');
        expect(fs.readFileSync(path.join(directory, 'ssh-ips.txt'), 'utf8')).to.equal('192.0.0.1\n');
        expect(fs.readFileSync(path.join(directory, 'ssh.htpasswd'), 'utf8')).to.equal('');
    });

    it('writes the lists and the derived credential, and signals the proxy', async () => {
        const result = await writer.apply('Alice', [{ host: 'build.example.com' }, { host: '93.184.216.34' }]);
        expect(result).to.deep.equal({ reloaded: true });
        expect(signalled).to.deep.equal(['Alice']);
        expect(read('alice', 'ssh-hosts.txt')).to.equal('.invalid\nbuild.example.com\n');
        expect(read('alice', 'ssh-ips.txt')).to.equal('192.0.0.1\n93.184.216.34\n');
        const credential = QaapRemoteSshProxyCredential.derive(`alice:${TENANT_SECRET}`);
        expect(read('alice', 'ssh.htpasswd')).to.equal(`${QaapRemoteSshProxyCredential.htpasswdLine(credential)}\n`);
        // Only the hash is on disk, never the password the tenant backend presents.
        expect(read('alice', 'ssh.htpasswd')).to.not.contain(credential.password);
        // The domains.txt of the 3128 listener is untouched.
        expect(read('alice', 'domains.txt')).to.equal('.invalid\n');
    });

    it('gives each tenant its own directory and its own credential', async () => {
        await writer.apply('alice', [{ host: 'a.example.com' }]);
        await writer.apply('bob', [{ host: 'b.example.com' }]);
        expect(read('alice', 'ssh-hosts.txt')).to.contain('a.example.com').and.to.not.contain('b.example.com');
        expect(read('bob', 'ssh-hosts.txt')).to.contain('b.example.com').and.to.not.contain('a.example.com');
        expect(read('alice', 'ssh.htpasswd')).to.not.equal(read('bob', 'ssh.htpasswd'));
    });

    it('removing the last server leaves the sentinels, so the proxy allows no SSH server', async () => {
        await writer.apply('alice', [{ host: 'a.example.com' }]);
        await writer.apply('alice', []);
        expect(read('alice', 'ssh-hosts.txt')).to.equal('.invalid\n');
        expect(read('alice', 'ssh-ips.txt')).to.equal('192.0.0.1\n');
    });

    it('replaces files atomically: no temporary file is left, and concurrent applies end with the last one', async () => {
        await Promise.all([
            writer.apply('alice', [{ host: 'one.example.com' }]),
            writer.apply('alice', [{ host: 'two.example.com' }]),
            writer.apply('alice', [{ host: 'three.example.com' }]),
        ]);
        expect(read('alice', 'ssh-hosts.txt')).to.equal('.invalid\nthree.example.com\n');
        const leftovers = fs.readdirSync(allowlist.directoryFor('alice')).filter(name => name.endsWith('.tmp'));
        expect(leftovers).to.deep.equal([]);
        for (const name of fs.readdirSync(allowlist.directoryFor('alice'))) {
            const mode = fs.statSync(path.join(allowlist.directoryFor('alice'), name)).mode & 0o777;
            // World-readable (Squid runs as `proxy`), writable by the control plane only.
            expect(mode & 0o022, name).to.equal(0);
        }
    });

    it('an unsafe host writes nothing at all', async () => {
        await writer.apply('alice', [{ host: 'good.example.com' }]);
        let failure: Error | undefined;
        await writer.apply('alice', [{ host: 'evil.example.com\nacl' }]).catch(error => { failure = error; });
        expect(failure?.message).to.match(/not safe/);
        expect(read('alice', 'ssh-hosts.txt')).to.equal('.invalid\ngood.example.com\n');
    });

    it('reports reloaded=false (files current) when the proxy could not be signalled', async () => {
        signalFails = true;
        expect(await writer.apply('alice', [{ host: 'a.example.com' }])).to.deep.equal({ reloaded: false });
        expect(read('alice', 'ssh-hosts.txt')).to.contain('a.example.com');
    });

    it('rejects when the control plane has no usable tenant secret, before touching any file', async () => {
        Object.assign(writer, { docker: { getTenantBackendAssertionSecret: () => { throw new Error('QAAP_TENANT_BACKEND_MASTER_SECRET must contain at least 32 characters'); } } });
        let failure: Error | undefined;
        await writer.apply('alice', [{ host: 'a.example.com' }]).catch(error => { failure = error; });
        expect(failure).to.be.instanceOf(Error);
        expect(fs.existsSync(allowlist.directoryFor('alice'))).to.equal(false);
    });
});
