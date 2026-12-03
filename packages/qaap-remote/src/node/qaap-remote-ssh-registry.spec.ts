// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { utils } from 'ssh2';
import {
    QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY,
    QAAP_REMOTE_SSH_MAX_HOSTS,
    QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY,
    QaapRemoteSshHostInput,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshRegistry, QaapRemoteSshRegistryError, resolveQaapRemoteSshDatabasePath } from './qaap-remote-ssh-registry';

const KEY_1 = Buffer.alloc(32, 1).toString('base64');
const KEY_2 = Buffer.alloc(32, 2).toString('base64');
const DAY = 24 * 60 * 60 * 1000;

describe('QaapRemoteSshRegistry', () => {
    let tmpDir: string;
    let databasePath: string;
    let connections: QaapSqliteConnectionRegistry;
    let clock: number;
    const policy = new QaapRemoteHostKeyPolicy();

    const sealing = (keys = `k1:${KEY_1}`): QaapSecretCipher => new QaapSecretCipher(parseQaapSecretKeys(keys));
    const validator = (): QaapRemoteSshHostValidator => {
        const instance = new QaapRemoteSshHostValidator();
        Object.assign(instance, { classifier: new QaapRemoteSshAddressClassifier() });
        return instance;
    };
    const open = (cipher: QaapSecretCipher = sealing(), env: NodeJS.ProcessEnv = {}): QaapRemoteSshRegistry => new QaapRemoteSshRegistry({
        validator: validator(), keys: new QaapRemoteSshKeyService(), policy, databasePath, cipher, connections, now: () => clock, env,
    });
    const rawRows = <T>(sql: string, ...params: Array<string | number>): T[] => {
        const database = new DatabaseSync(databasePath, { readOnly: true });
        try {
            return database.prepare(sql).all(...params) as unknown as T[];
        } finally {
            database.close();
        }
    };
    const input = (extra: Partial<QaapRemoteSshHostInput> = {}): QaapRemoteSshHostInput => ({ label: 'Build box', host: 'build.example.com', username: 'deploy', ...extra });
    const code = (operation: () => unknown): string | undefined => {
        try {
            operation();
        } catch (error) {
            return error instanceof QaapRemoteSshRegistryError ? error.code : `other:${String(error)}`;
        }
        return undefined;
    };

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-registry-'));
        databasePath = path.join(tmpDir, 'remote-ssh.sqlite');
        connections = new QaapSqliteConnectionRegistry();
        clock = Date.UTC(2026, 11, 3, 12);
    });

    afterEach(() => {
        connections.closeAll();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('stores the database where QAAP_REMOTE_SSH_DB_PATH says, or under ~/.qaap', () => {
        expect(resolveQaapRemoteSshDatabasePath({ QAAP_REMOTE_SSH_DB_PATH: ' /x/y.sqlite ' })).to.equal('/x/y.sqlite');
        expect(resolveQaapRemoteSshDatabasePath({})).to.equal(path.join(os.homedir(), '.qaap', 'remote-ssh.sqlite'));
    });

    describe('create', () => {
        it('registers a server with a generated ed25519 key, pending host key, on port 22', () => {
            const record = open().create('Alice', input());
            expect(record).to.include({ owner: 'alice', label: 'Build box', host: 'build.example.com', port: 22, username: 'deploy', importedKey: false, publicKeyType: 'ssh-ed25519' });
            expect(record.hostKey).to.equal(undefined);
            expect(record.id).to.match(/^[0-9a-f-]{36}$/);
            expect(open().list('alice')).to.have.length(1);
        });

        it('normalizes the host (punycode, lower case, canonical IP)', () => {
            const registry = open();
            expect(registry.create('alice', input({ host: 'Build.Example.COM.' })).host).to.equal('build.example.com');
            expect(registry.create('alice', input({ host: '2A00:1450::1', label: 'v6' })).host).to.equal('2a00:1450::1');
        });

        it('refuses every blocked destination before touching the database', () => {
            const registry = open();
            for (const host of ['localhost', 'a.local', 'qaaq.dev', '10.0.0.1', '169.254.169.254', '100.64.0.1', '2130706433', '::1', '[::ffff:127.0.0.1]', 'fd00::1']) {
                expect(code(() => registry.create('alice', input({ host }))), host).to.equal('invalid-host');
            }
            expect(registry.list('alice')).to.have.length(0);
            expect(registry.creationsLeftToday('alice')).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY);
        });

        it('refuses anything but port 22, an invalid label and an invalid user name', () => {
            const registry = open();
            expect(code(() => registry.create('alice', input({ port: 2222 })))).to.equal('invalid-input');
            expect(code(() => registry.create('alice', input({ port: 22 })))).to.equal(undefined);
            expect(code(() => registry.create('alice', input({ label: '' })))).to.equal('invalid-input');
            expect(code(() => registry.create('alice', input({ label: 'x'.repeat(61) })))).to.equal('invalid-input');
            expect(code(() => registry.create('alice', input({ label: 'bad\nlabel', host: 'b.example.com' })))).to.equal('invalid-input');
            for (const username of ['', '-oProxyCommand=x', 'a b', 'root;ls', 'x'.repeat(33), 'a@b', '$(id)', undefined]) {
                expect(code(() => registry.create('alice', input({ username: username as string, host: 'c.example.com' }))), String(username)).to.equal('invalid-input');
            }
            expect(code(() => registry.create('', input()))).to.equal('invalid-owner');
        });

        it('refuses the same server and user name twice, but allows another user name', () => {
            const registry = open();
            registry.create('alice', input());
            expect(code(() => registry.create('alice', input({ label: 'again' })))).to.equal('host-exists');
            expect(code(() => registry.create('alice', input({ username: 'other' })))).to.equal(undefined);
            expect(code(() => registry.create('bob', input()))).to.equal(undefined);
        });

        it('imports a key of the user, flags it and never accepts an encrypted or public one', () => {
            const registry = open();
            const own = utils.generateKeyPairSync('ed25519');
            const record = registry.create('alice', input({ privateKey: own.private }));
            expect(record.importedKey).to.equal(true);
            expect(registry.summarize(record).publicKey).to.equal(own.public.split(' ').slice(0, 2).join(' '));
            expect(code(() => registry.create('alice', input({ host: 'd.example.com', privateKey: own.public })))).to.equal('invalid-key');
            expect(code(() => registry.create('alice', input({ host: 'e.example.com', privateKey: 'garbage' })))).to.equal('invalid-key');
        });
    });

    describe('limits', () => {
        it(`allows at most ${QAAP_REMOTE_SSH_MAX_HOSTS} servers per user`, () => {
            const registry = open();
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_HOSTS; index++) {
                registry.create('alice', input({ label: `h${index}`, host: `h${index}.example.com` }));
                clock += DAY; // keep the daily limit out of the way
            }
            expect(code(() => registry.create('alice', input({ host: 'extra.example.com' })))).to.equal('host-limit');
            expect(code(() => registry.create('bob', input({ host: 'extra.example.com' })))).to.equal(undefined);
            const first = registry.list('alice')[0];
            registry.remove('alice', first.id);
            expect(code(() => registry.create('alice', input({ host: 'extra.example.com' })))).to.equal(undefined);
        });

        it(`allows at most ${QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY} additions in a rolling day, and deleting does not give the slot back`, () => {
            const registry = open();
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY; index++) {
                const record = registry.create('alice', input({ label: `h${index}`, host: `h${index}.example.com` }));
                registry.remove('alice', record.id);
            }
            expect(registry.creationsLeftToday('alice')).to.equal(0);
            expect(code(() => registry.create('alice', input({ host: 'one-more.example.com' })))).to.equal('daily-limit');
            // Another user is not affected.
            expect(code(() => registry.create('bob', input()))).to.equal(undefined);
            // The window rolls.
            clock += DAY + 1;
            expect(registry.creationsLeftToday('alice')).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY);
            expect(code(() => registry.create('alice', input({ host: 'one-more.example.com' })))).to.equal(undefined);
        });

        it('a refused creation does not use a slot', () => {
            const registry = open();
            registry.create('alice', input());
            expect(code(() => registry.create('alice', input()))).to.equal('host-exists');
            expect(registry.creationsLeftToday('alice')).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY - 1);
        });
    });

    describe('key replacement limit', () => {
        it(`allows ${QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY} replacements per server per rolling day`, () => {
            const registry = open();
            const first = registry.create('alice', input());
            const second = registry.create('alice', input({ host: 'other.example.com' }));
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY; index++) {
                expect(code(() => registry.regenerateKey('alice', first.id)), String(index)).to.equal(undefined);
            }
            const before = registry.get('alice', first.id)?.keyFingerprint;
            expect(code(() => registry.regenerateKey('alice', first.id))).to.equal('key-limit');
            expect(registry.get('alice', first.id)?.keyFingerprint).to.equal(before);
            // Another server, another owner, and an invalid key that never replaced anything are not affected.
            expect(code(() => registry.regenerateKey('alice', second.id))).to.equal(undefined);
            clock += DAY + 1;
            expect(code(() => registry.regenerateKey('alice', first.id))).to.equal(undefined);
        });

        it('does not count a refused key', () => {
            const registry = open();
            const { id } = registry.create('alice', input());
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY + 2; index++) {
                expect(code(() => registry.regenerateKey('alice', id, { privateKey: 'junk' }))).to.equal('invalid-key');
            }
            expect(code(() => registry.regenerateKey('alice', id))).to.equal(undefined);
        });
    });

    describe('the private key', () => {
        it('is sealed at rest, bound to ssh:<login>:<hostId>:privateKey', () => {
            const registry = open();
            const record = registry.create('Alice', input());
            const [row] = rawRows<{ private_key: string }>('SELECT private_key FROM remote_ssh_hosts WHERE id = ?', record.id);
            expect(row.private_key).to.match(/^qaapenc:v1:k1:/);
            expect(row.private_key).to.not.contain('PRIVATE KEY');
            const opened = registry.openPrivateKey('alice', record.id).toString('utf8');
            expect(opened).to.contain('BEGIN OPENSSH PRIVATE KEY');
            expect(QaapRemoteSshRegistry.aad('alice', record.id, 'privateKey')).to.equal(`ssh:alice:${record.id}:privateKey`);
            expect(QaapRemoteSshRegistry.aad('a:b', 'id', 'privateKey')).to.equal('ssh:a%3Ab:id:privateKey');
        });

        it('opens only for the same user, host and field (a copied value is useless elsewhere)', () => {
            const registry = open();
            const alice = registry.create('alice', input());
            const bob = registry.create('bob', input());
            const database = new DatabaseSync(databasePath);
            try {
                const [stolen] = rawRows<{ private_key: string }>('SELECT private_key FROM remote_ssh_hosts WHERE id = ?', alice.id);
                database.prepare('UPDATE remote_ssh_hosts SET private_key = ? WHERE id = ?').run(stolen.private_key, bob.id);
            } finally {
                database.close();
            }
            expect(code(() => registry.openPrivateKey('bob', bob.id))).to.equal('invalid-key');
            expect(registry.openPrivateKey('alice', alice.id).length).to.be.greaterThan(100);
        });

        it('cannot be opened for another owner’s server', () => {
            const registry = open();
            const alice = registry.create('alice', input());
            expect(code(() => registry.openPrivateKey('bob', alice.id))).to.equal('not-found');
        });

        it('does not open with another sealing key, and says so without leaking', () => {
            const record = open().create('alice', input());
            connections.closeAll();
            const other = open(sealing(`k2:${KEY_2}`));
            expect(code(() => other.openPrivateKey('alice', record.id))).to.equal('invalid-key');
        });

        it('is never in a summary, a list or any JSON the endpoint can build', () => {
            const registry = open();
            const own = utils.generateKeyPairSync('ed25519');
            const record = registry.create('alice', input({ privateKey: own.private }));
            const privateBody = own.private.split('\n').slice(1, -2).join('');
            const serialized = JSON.stringify([registry.summarize(record), registry.summarizeList('alice'), record]);
            expect(serialized).to.not.contain('PRIVATE KEY');
            expect(serialized).to.not.contain(privateBody.slice(0, 40));
            expect(serialized).to.not.contain('private_key');
            expect(Object.keys(record)).to.not.include.members(['privateKey', 'private_key']);
        });

        it('is refused when sealing is on and the stored value is plain text', () => {
            const registry = open();
            const record = registry.create('alice', input());
            const plain = registry.openPrivateKey('alice', record.id).toString('utf8');
            const database = new DatabaseSync(databasePath);
            try {
                database.prepare('UPDATE remote_ssh_hosts SET private_key = ? WHERE id = ?').run(plain, record.id);
            } finally {
                database.close();
            }
            expect(code(() => registry.openPrivateKey('alice', record.id))).to.equal('invalid-key');
            // Without sealing (development) plain text is what the registry itself writes, so it keeps opening.
            connections.closeAll();
            expect(open(new QaapSecretCipher([])).openPrivateKey('alice', record.id).toString('utf8')).to.equal(plain);
        });

        it('is really erased on delete: the connection runs with secure_delete', () => {
            open();
            const row = connections.acquire(databasePath).database.prepare('PRAGMA secure_delete').get() as { secure_delete: number };
            expect(Number(row.secure_delete)).to.equal(1);
        });

        it('is refused in production without QAAP_SECRETS_KEYS instead of being stored in the clear', () => {
            const registry = open(new QaapSecretCipher([]), { NODE_ENV: 'production' });
            expect(code(() => registry.create('alice', input()))).to.equal('sealing-unavailable');
            const development = open(new QaapSecretCipher([]), { NODE_ENV: 'development' });
            expect(code(() => development.create('alice', input()))).to.equal(undefined);
        });

        it('is replaced by regenerateKey: new public key, old one gone, host key kept', () => {
            const registry = open();
            const record = registry.create('alice', input());
            const pin = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '')}` };
            registry.confirmHostKey('alice', record.id, pin);
            clock += 1000;
            const before = registry.openPrivateKey('alice', record.id).toString('utf8');
            const regenerated = registry.regenerateKey('alice', record.id);
            expect(regenerated.publicKeyBase64).to.not.equal(record.publicKeyBase64);
            expect(regenerated.keyFingerprint).to.not.equal(record.keyFingerprint);
            expect(regenerated.keyCreatedAt).to.equal(clock);
            expect(registry.openPrivateKey('alice', record.id).toString('utf8')).to.not.equal(before);
            expect(regenerated.hostKey?.fingerprint).to.equal(pin.fingerprint);
            const own = utils.generateKeyPairSync('ed25519');
            expect(registry.regenerateKey('alice', record.id, { privateKey: own.private }).importedKey).to.equal(true);
            expect(code(() => registry.regenerateKey('alice', record.id, { privateKey: 'junk' }))).to.equal('invalid-key');
            expect(code(() => registry.regenerateKey('bob', record.id))).to.equal('not-found');
        });
    });

    describe('host key (TOFU)', () => {
        const pin = (byte: number): { algorithm: string; fingerprint: string } =>
            ({ algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, byte).toString('base64').replace(/=+$/, '')}` });

        it('starts pending, becomes confirmed, and reads back through the verifier seam', async () => {
            const registry = open();
            const record = registry.create('alice', input());
            expect(registry.summarize(record).status).to.equal('pending-host-key');
            clock += 5;
            const confirmed = registry.confirmHostKey('alice', record.id, pin(3));
            expect(confirmed.hostKey).to.deep.equal({ ...pin(3), confirmedAt: clock });
            expect(registry.summarize(confirmed)).to.include({ status: 'host-key-confirmed' });
            expect(registry.hostKey('alice', record.id)?.fingerprint).to.equal(pin(3).fingerprint);
        });

        it('confirming is idempotent for the same key and conflicts with a different one until forgotten', () => {
            const registry = open();
            const { id } = registry.create('alice', input());
            registry.confirmHostKey('alice', id, pin(3));
            expect(code(() => registry.confirmHostKey('alice', id, pin(3)))).to.equal(undefined);
            expect(code(() => registry.confirmHostKey('alice', id, pin(4)))).to.equal('host-key-conflict');
            const forgotten = registry.forgetHostKey('alice', id);
            expect(forgotten.hostKey).to.equal(undefined);
            expect(registry.summarize(forgotten).status).to.equal('pending-host-key');
            expect(code(() => registry.confirmHostKey('alice', id, pin(4)))).to.equal(undefined);
        });

        it('refuses a malformed pin and another owner’s server', () => {
            const registry = open();
            const { id } = registry.create('alice', input());
            expect(code(() => registry.confirmHostKey('alice', id, { algorithm: 'ssh-ed25519', fingerprint: 'nope' }))).to.equal('invalid-input');
            expect(code(() => registry.confirmHostKey('bob', id, pin(3)))).to.equal('not-found');
            expect(code(() => registry.forgetHostKey('bob', id))).to.equal('not-found');
        });
    });

    describe('ownership', () => {
        it('never lists, reads, changes or removes another owner’s servers', () => {
            const registry = open();
            const alice = registry.create('alice', input());
            expect(registry.list('bob')).to.have.length(0);
            expect(registry.get('bob', alice.id)).to.equal(undefined);
            expect(registry.remove('bob', alice.id)).to.equal(false);
            expect(code(() => registry.regenerateKey('bob', alice.id))).to.equal('not-found');
            expect(registry.list('alice')).to.have.length(1);
            expect(registry.get('ALICE ', alice.id)?.id).to.equal(alice.id);
        });

        it('removing a server removes its key and fingerprint', () => {
            const registry = open();
            const { id } = registry.create('alice', input());
            expect(registry.remove('alice', id)).to.equal(true);
            expect(registry.remove('alice', id)).to.equal(false);
            expect(rawRows('SELECT 1 FROM remote_ssh_hosts WHERE id = ?', id)).to.have.length(0);
        });
    });

    describe('summary', () => {
        it('carries the public line, its fingerprint and the authorized_keys line, in the order of creation', () => {
            const registry = open();
            const first = registry.create('Alice', input());
            clock += 10;
            registry.create('alice', input({ host: 'second.example.com', label: 'Second' }));
            const list = registry.summarizeList('alice');
            expect(list.hosts.map(host => host.label)).to.deep.equal(['Build box', 'Second']);
            expect(list.max).to.equal(QAAP_REMOTE_SSH_MAX_HOSTS);
            expect(list.creationsLeftToday).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY - 2);
            const summary = list.hosts[0];
            expect(summary.publicKey).to.equal(`ssh-ed25519 ${first.publicKeyBase64}`);
            expect(summary.authorizedKeysLine).to.equal(`restrict,pty ssh-ed25519 ${first.publicKeyBase64} qaaq:alice`);
            expect(summary.keyFingerprint).to.equal(first.keyFingerprint);
        });
    });
});
