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
import { QAAP_SQLITE_SCHEMA_VERSION, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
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
import { QaapRemoteSshTestServer } from './test/qaap-remote-ssh-test-server';

const KEY_1 = Buffer.alloc(32, 1).toString('base64');
const KEY_2 = Buffer.alloc(32, 2).toString('base64');
const DAY = 24 * 60 * 60 * 1000;
const ALICE = { login: 'alice', githubId: 1001 };
const BOB = { login: 'bob', githubId: 1002 };
/** Same account as {@link ALICE}, as the login can arrive from GitHub with other capitals. */
const ALICE_CASED = { login: 'Alice', githubId: 1001 };
/** Another account that now owns the login `alice` (it was renamed, then reclaimed). */
const ALICE_NEW_ACCOUNT = { login: 'alice', githubId: 2002 };
const NO_LOGIN = { login: '', githubId: 1001 };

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
            const record = open().create(ALICE_CASED, input());
            expect(record).to.include({ owner: 'alice', label: 'Build box', host: 'build.example.com', port: 22, username: 'deploy', importedKey: false, publicKeyType: 'ssh-ed25519' });
            expect(record.hostKey).to.equal(undefined);
            expect(record.id).to.match(/^[0-9a-f-]{36}$/);
            expect(open().list(ALICE)).to.have.length(1);
        });

        it('normalizes the host (punycode, lower case, canonical IP)', () => {
            const registry = open();
            expect(registry.create(ALICE, input({ host: 'Build.Example.COM.' })).host).to.equal('build.example.com');
            expect(registry.create(ALICE, input({ host: '2A00:1450::1', label: 'v6' })).host).to.equal('2a00:1450::1');
        });

        it('refuses every blocked destination before touching the database', () => {
            const registry = open();
            for (const host of ['localhost', 'a.local', 'qaaq.dev', '10.0.0.1', '169.254.169.254', '100.64.0.1', '2130706433', '::1', '[::ffff:127.0.0.1]', 'fd00::1']) {
                expect(code(() => registry.create(ALICE, input({ host }))), host).to.equal('invalid-host');
            }
            expect(registry.list(ALICE)).to.have.length(0);
            expect(registry.creationsLeftToday(ALICE)).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY);
        });

        it('refuses anything but port 22, an invalid label and an invalid user name', () => {
            const registry = open();
            expect(code(() => registry.create(ALICE, input({ port: 2222 })))).to.equal('invalid-input');
            expect(code(() => registry.create(ALICE, input({ port: 22 })))).to.equal(undefined);
            expect(code(() => registry.create(ALICE, input({ label: '' })))).to.equal('invalid-input');
            expect(code(() => registry.create(ALICE, input({ label: 'x'.repeat(61) })))).to.equal('invalid-input');
            expect(code(() => registry.create(ALICE, input({ label: 'bad\nlabel', host: 'b.example.com' })))).to.equal('invalid-input');
            for (const username of ['', '-oProxyCommand=x', 'a b', 'root;ls', 'x'.repeat(33), 'a@b', '$(id)', undefined]) {
                expect(code(() => registry.create(ALICE, input({ username: username as string, host: 'c.example.com' }))), String(username)).to.equal('invalid-input');
            }
            expect(code(() => registry.create(NO_LOGIN, input()))).to.equal('invalid-owner');
        });

        it('refuses the same server and user name twice, but allows another user name', () => {
            const registry = open();
            registry.create(ALICE, input());
            expect(code(() => registry.create(ALICE, input({ label: 'again' })))).to.equal('host-exists');
            expect(code(() => registry.create(ALICE, input({ username: 'other' })))).to.equal(undefined);
            expect(code(() => registry.create(BOB, input()))).to.equal(undefined);
        });

        it('imports a key of the user, flags it and never accepts an encrypted or public one', () => {
            const registry = open();
            const own = QaapRemoteSshTestServer.generateHostKey();
            const record = registry.create(ALICE, input({ privateKey: own.private }));
            expect(record.importedKey).to.equal(true);
            expect(registry.summarize(record).publicKey).to.equal(own.public.split(' ').slice(0, 2).join(' '));
            expect(code(() => registry.create(ALICE, input({ host: 'd.example.com', privateKey: own.public })))).to.equal('invalid-key');
            expect(code(() => registry.create(ALICE, input({ host: 'e.example.com', privateKey: 'garbage' })))).to.equal('invalid-key');
        });
    });

    describe('limits', () => {
        it(`allows at most ${QAAP_REMOTE_SSH_MAX_HOSTS} servers per user`, () => {
            const registry = open();
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_HOSTS; index++) {
                registry.create(ALICE, input({ label: `h${index}`, host: `h${index}.example.com` }));
                clock += DAY; // keep the daily limit out of the way
            }
            expect(code(() => registry.create(ALICE, input({ host: 'extra.example.com' })))).to.equal('host-limit');
            expect(code(() => registry.create(BOB, input({ host: 'extra.example.com' })))).to.equal(undefined);
            const first = registry.list(ALICE)[0];
            registry.remove(ALICE, first.id);
            expect(code(() => registry.create(ALICE, input({ host: 'extra.example.com' })))).to.equal(undefined);
        });

        it(`allows at most ${QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY} additions in a rolling day, and deleting does not give the slot back`, () => {
            const registry = open();
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY; index++) {
                const record = registry.create(ALICE, input({ label: `h${index}`, host: `h${index}.example.com` }));
                registry.remove(ALICE, record.id);
            }
            expect(registry.creationsLeftToday(ALICE)).to.equal(0);
            expect(code(() => registry.create(ALICE, input({ host: 'one-more.example.com' })))).to.equal('daily-limit');
            // Another user is not affected.
            expect(code(() => registry.create(BOB, input()))).to.equal(undefined);
            // The window rolls.
            clock += DAY + 1;
            expect(registry.creationsLeftToday(ALICE)).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY);
            expect(code(() => registry.create(ALICE, input({ host: 'one-more.example.com' })))).to.equal(undefined);
        });

        it('a refused creation does not use a slot', () => {
            const registry = open();
            registry.create(ALICE, input());
            expect(code(() => registry.create(ALICE, input()))).to.equal('host-exists');
            expect(registry.creationsLeftToday(ALICE)).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY - 1);
        });
    });

    describe('key replacement limit', () => {
        it(`allows ${QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY} replacements per server per rolling day`, () => {
            const registry = open();
            const first = registry.create(ALICE, input());
            const second = registry.create(ALICE, input({ host: 'other.example.com' }));
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY; index++) {
                expect(code(() => registry.regenerateKey(ALICE, first.id)), String(index)).to.equal(undefined);
            }
            const before = registry.get(ALICE, first.id)?.keyFingerprint;
            expect(code(() => registry.regenerateKey(ALICE, first.id))).to.equal('key-limit');
            expect(registry.get(ALICE, first.id)?.keyFingerprint).to.equal(before);
            // Another server, another owner, and an invalid key that never replaced anything are not affected.
            expect(code(() => registry.regenerateKey(ALICE, second.id))).to.equal(undefined);
            clock += DAY + 1;
            expect(code(() => registry.regenerateKey(ALICE, first.id))).to.equal(undefined);
        });

        it('does not count a refused key', () => {
            const registry = open();
            const { id } = registry.create(ALICE, input());
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY + 2; index++) {
                expect(code(() => registry.regenerateKey(ALICE, id, { privateKey: 'junk' }))).to.equal('invalid-key');
            }
            expect(code(() => registry.regenerateKey(ALICE, id))).to.equal(undefined);
        });
    });

    describe('the private key', () => {
        it('is sealed at rest, bound to ssh:<login>:<githubId>:<hostId>:privateKey', () => {
            const registry = open();
            const record = registry.create(ALICE_CASED, input());
            const [row] = rawRows<{ private_key: string }>('SELECT private_key FROM remote_ssh_hosts WHERE id = ?', record.id);
            expect(row.private_key).to.match(/^qaapenc:v1:k1:/);
            expect(row.private_key).to.not.contain('PRIVATE KEY');
            const opened = registry.openPrivateKey(ALICE, record.id).toString('utf8');
            expect(opened).to.contain('BEGIN OPENSSH PRIVATE KEY');
            expect(QaapRemoteSshRegistry.aad('alice', 1001, record.id, 'privateKey')).to.equal(`ssh:alice:1001:${record.id}:privateKey`);
            expect(QaapRemoteSshRegistry.aad('a:b', 7, 'id', 'privateKey')).to.equal('ssh:a%3Ab:7:id:privateKey');
            expect(QaapRemoteSshRegistry.legacyAad('alice', record.id, 'privateKey')).to.equal(`ssh:alice:${record.id}:privateKey`);
        });

        it('opens only for the same user, host and field (a copied value is useless elsewhere)', () => {
            const registry = open();
            const alice = registry.create(ALICE, input());
            const bob = registry.create(BOB, input());
            const database = new DatabaseSync(databasePath);
            try {
                const [stolen] = rawRows<{ private_key: string }>('SELECT private_key FROM remote_ssh_hosts WHERE id = ?', alice.id);
                database.prepare('UPDATE remote_ssh_hosts SET private_key = ? WHERE id = ?').run(stolen.private_key, bob.id);
            } finally {
                database.close();
            }
            expect(code(() => registry.openPrivateKey(BOB, bob.id))).to.equal('invalid-key');
            expect(registry.openPrivateKey(ALICE, alice.id).length).to.be.greaterThan(100);
        });

        it('cannot be opened for another owner’s server', () => {
            const registry = open();
            const alice = registry.create(ALICE, input());
            expect(code(() => registry.openPrivateKey(BOB, alice.id))).to.equal('not-found');
        });

        it('does not open with another sealing key, and says so without leaking', () => {
            const record = open().create(ALICE, input());
            connections.closeAll();
            const other = open(sealing(`k2:${KEY_2}`));
            expect(code(() => other.openPrivateKey(ALICE, record.id))).to.equal('invalid-key');
        });

        it('is never in a summary, a list or any JSON the endpoint can build', () => {
            const registry = open();
            const own = QaapRemoteSshTestServer.generateHostKey();
            const record = registry.create(ALICE, input({ privateKey: own.private }));
            const privateBody = own.private.split('\n').slice(1, -2).join('');
            const serialized = JSON.stringify([registry.summarize(record), registry.summarizeList(ALICE), record]);
            expect(serialized).to.not.contain('PRIVATE KEY');
            expect(serialized).to.not.contain(privateBody.slice(0, 40));
            expect(serialized).to.not.contain('private_key');
            expect(Object.keys(record)).to.not.include.members(['privateKey', 'private_key']);
        });

        it('is refused when sealing is on and the stored value is plain text', () => {
            const registry = open();
            const record = registry.create(ALICE, input());
            const plain = registry.openPrivateKey(ALICE, record.id).toString('utf8');
            const database = new DatabaseSync(databasePath);
            try {
                database.prepare('UPDATE remote_ssh_hosts SET private_key = ? WHERE id = ?').run(plain, record.id);
            } finally {
                database.close();
            }
            expect(code(() => registry.openPrivateKey(ALICE, record.id))).to.equal('invalid-key');
            // Without sealing (development) plain text is what the registry itself writes, so it keeps opening.
            connections.closeAll();
            expect(open(new QaapSecretCipher([])).openPrivateKey(ALICE, record.id).toString('utf8')).to.equal(plain);
        });

        it('is really erased on delete: the connection runs with secure_delete', () => {
            open();
            const row = connections.acquire(databasePath).database.prepare('PRAGMA secure_delete').get() as { secure_delete: number };
            expect(Number(row.secure_delete)).to.equal(1);
        });

        it('is refused in production without QAAP_SECRETS_KEYS instead of being stored in the clear', () => {
            const registry = open(new QaapSecretCipher([]), { NODE_ENV: 'production' });
            expect(code(() => registry.create(ALICE, input()))).to.equal('sealing-unavailable');
            const development = open(new QaapSecretCipher([]), { NODE_ENV: 'development' });
            expect(code(() => development.create(ALICE, input()))).to.equal(undefined);
        });

        it('is replaced by regenerateKey: new public key, old one gone, host key kept', () => {
            const registry = open();
            const record = registry.create(ALICE, input());
            const pin = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '')}` };
            registry.confirmHostKey(ALICE, record.id, pin);
            clock += 1000;
            const before = registry.openPrivateKey(ALICE, record.id).toString('utf8');
            const regenerated = registry.regenerateKey(ALICE, record.id);
            expect(regenerated.publicKeyBase64).to.not.equal(record.publicKeyBase64);
            expect(regenerated.keyFingerprint).to.not.equal(record.keyFingerprint);
            expect(regenerated.keyCreatedAt).to.equal(clock);
            expect(registry.openPrivateKey(ALICE, record.id).toString('utf8')).to.not.equal(before);
            expect(regenerated.hostKey?.fingerprint).to.equal(pin.fingerprint);
            const own = QaapRemoteSshTestServer.generateHostKey();
            expect(registry.regenerateKey(ALICE, record.id, { privateKey: own.private }).importedKey).to.equal(true);
            expect(code(() => registry.regenerateKey(ALICE, record.id, { privateKey: 'junk' }))).to.equal('invalid-key');
            expect(code(() => registry.regenerateKey(BOB, record.id))).to.equal('not-found');
        });
    });

    describe('host key (TOFU)', () => {
        const pin = (byte: number): { algorithm: string; fingerprint: string } =>
            ({ algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, byte).toString('base64').replace(/=+$/, '')}` });

        it('starts pending, becomes confirmed, and reads back through the verifier seam', async () => {
            const registry = open();
            const record = registry.create(ALICE, input());
            expect(registry.summarize(record).status).to.equal('pending-host-key');
            clock += 5;
            const confirmed = registry.confirmHostKey(ALICE, record.id, pin(3));
            expect(confirmed.hostKey).to.deep.equal({ ...pin(3), confirmedAt: clock });
            expect(registry.summarize(confirmed)).to.include({ status: 'host-key-confirmed' });
            expect(registry.hostKey(ALICE, record.id)?.fingerprint).to.equal(pin(3).fingerprint);
        });

        it('confirming is idempotent for the same key and conflicts with a different one until forgotten', () => {
            const registry = open();
            const { id } = registry.create(ALICE, input());
            registry.confirmHostKey(ALICE, id, pin(3));
            expect(code(() => registry.confirmHostKey(ALICE, id, pin(3)))).to.equal(undefined);
            expect(code(() => registry.confirmHostKey(ALICE, id, pin(4)))).to.equal('host-key-conflict');
            const forgotten = registry.forgetHostKey(ALICE, id);
            expect(forgotten.hostKey).to.equal(undefined);
            expect(registry.summarize(forgotten).status).to.equal('pending-host-key');
            expect(code(() => registry.confirmHostKey(ALICE, id, pin(4)))).to.equal(undefined);
        });

        it('refuses a malformed pin and another owner’s server', () => {
            const registry = open();
            const { id } = registry.create(ALICE, input());
            expect(code(() => registry.confirmHostKey(ALICE, id, { algorithm: 'ssh-ed25519', fingerprint: 'nope' }))).to.equal('invalid-input');
            expect(code(() => registry.confirmHostKey(BOB, id, pin(3)))).to.equal('not-found');
            expect(code(() => registry.forgetHostKey(BOB, id))).to.equal('not-found');
        });
    });

    describe('ownership', () => {
        it('never lists, reads, changes or removes another owner’s servers', () => {
            const registry = open();
            const alice = registry.create(ALICE, input());
            expect(registry.list(BOB)).to.have.length(0);
            expect(registry.get(BOB, alice.id)).to.equal(undefined);
            expect(registry.remove(BOB, alice.id)).to.equal(false);
            expect(code(() => registry.regenerateKey(BOB, alice.id))).to.equal('not-found');
            expect(registry.list(ALICE)).to.have.length(1);
            expect(registry.get({ login: 'ALICE ', githubId: ALICE.githubId }, alice.id)?.id).to.equal(alice.id);
        });

        it('removing a server removes its key and fingerprint', () => {
            const registry = open();
            const { id } = registry.create(ALICE, input());
            expect(registry.remove(ALICE, id)).to.equal(true);
            expect(registry.remove(ALICE, id)).to.equal(false);
            expect(rawRows('SELECT 1 FROM remote_ssh_hosts WHERE id = ?', id)).to.have.length(0);
        });
    });

    describe('summary', () => {
        it('carries the public line, its fingerprint and the authorized_keys line, in the order of creation', () => {
            const registry = open();
            const first = registry.create(ALICE_CASED, input());
            clock += 10;
            registry.create(ALICE, input({ host: 'second.example.com', label: 'Second' }));
            const list = registry.summarizeList(ALICE);
            expect(list.hosts.map(host => host.label)).to.deep.equal(['Build box', 'Second']);
            expect(list.max).to.equal(QAAP_REMOTE_SSH_MAX_HOSTS);
            expect(list.creationsLeftToday).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY - 2);
            const summary = list.hosts[0];
            expect(summary.publicKey).to.equal(`ssh-ed25519 ${first.publicKeyBase64}`);
            expect(summary.authorizedKeysLine).to.equal(`restrict,pty ssh-ed25519 ${first.publicKeyBase64} qaaq:alice`);
            expect(summary.keyFingerprint).to.equal(first.keyFingerprint);
        });
    });
    describe('binding to the GitHub account id', () => {
        const legacySchema = `
            CREATE TABLE remote_ssh_hosts (
                owner TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL,
                host_key_algorithm TEXT, host_key_fingerprint TEXT, host_key_confirmed_at INTEGER, private_key TEXT NOT NULL,
                public_key_type TEXT NOT NULL, public_key TEXT NOT NULL, key_fingerprint TEXT NOT NULL, key_imported INTEGER NOT NULL,
                key_created_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                PRIMARY KEY (owner, id), UNIQUE (owner, host, port, username)
            );
            CREATE TABLE remote_ssh_creations (owner TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (owner, id));
            CREATE TABLE remote_ssh_key_regenerations (owner TEXT NOT NULL, host_id TEXT NOT NULL, created_at INTEGER NOT NULL);
        `;
        const HOST_ID = '11111111-1111-4111-8111-111111111111';
        const HOST_ID_2 = '22222222-2222-4222-8222-222222222222';

        /** A database exactly as F2a left it: login-only owner, AAD without the id. Returns the plain key of each row. */
        const seedF2a = (rows: Array<{ login: string; id: string; host: string; sealWith?: QaapSecretCipher }>): Map<string, string> => {
            const plain = new Map<string, string>();
            const cipher = sealing();
            const database = new DatabaseSync(databasePath);
            try {
                database.exec(legacySchema);
                for (const row of rows) {
                    const own = QaapRemoteSshTestServer.generateHostKey();
                    const pair = new QaapRemoteSshKeyService().read(own.private);
                    plain.set(row.id, pair.privateKey);
                    database.prepare(`
                        INSERT INTO remote_ssh_hosts VALUES (?, ?, 'Old', ?, 22, 'deploy', NULL, NULL, NULL, ?, ?, ?, ?, 0, ?, ?, ?)
                    `).run(
                        row.login, row.id, row.host,
                        (row.sealWith ?? cipher).encrypt(pair.privateKey, QaapRemoteSshRegistry.legacyAad(row.login, row.id, 'privateKey')),
                        pair.type, pair.publicKeyBase64, pair.fingerprint, clock, clock, clock,
                    );
                }
            } finally {
                database.close();
            }
            return plain;
        };

        it('refuses an owner without a usable account id, for every operation, and falls back to nothing', () => {
            const registry = open();
            const record = registry.create(ALICE, input());
            for (const githubId of [undefined, 0, -3, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, '1001' as unknown as number]) {
                const who = { login: 'alice', githubId };
                const label = String(githubId);
                expect(code(() => registry.list(who)), label).to.equal('github-id-required');
                expect(code(() => registry.get(who, record.id)), label).to.equal('github-id-required');
                expect(code(() => registry.create(who, input({ host: 'other.example.com' }))), label).to.equal('github-id-required');
                expect(code(() => registry.openPrivateKey(who, record.id)), label).to.equal('github-id-required');
                expect(code(() => registry.regenerateKey(who, record.id)), label).to.equal('github-id-required');
                expect(code(() => registry.remove(who, record.id)), label).to.equal('github-id-required');
                expect(code(() => registry.summarizeList(who)), label).to.equal('github-id-required');
            }
            expect(registry.list(ALICE)).to.have.length(1);
        });

        it('keeps the account id on the record and in the row', () => {
            const record = open().create(ALICE, input());
            expect(record.ownerGithubId).to.equal(1001);
            expect(rawRows<{ owner_github_id: number }>('SELECT owner_github_id FROM remote_ssh_hosts WHERE id = ?', record.id)[0].owner_github_id).to.equal(1001);
        });

        it('hides the servers of a login from another account that now has that login', () => {
            const registry = open();
            const record = registry.create(ALICE, input());
            const imposter = ALICE_NEW_ACCOUNT;
            expect(registry.list(imposter)).to.have.length(0);
            expect(registry.get(imposter, record.id)).to.equal(undefined);
            expect(code(() => registry.openPrivateKey(imposter, record.id))).to.equal('not-found');
            expect(code(() => registry.regenerateKey(imposter, record.id))).to.equal('not-found');
            expect(code(() => registry.confirmHostKey(imposter, record.id, { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${'A'.repeat(43)}` }))).to.equal('not-found');
            expect(code(() => registry.forgetHostKey(imposter, record.id))).to.equal('not-found');
            expect(registry.remove(imposter, record.id)).to.equal(false);
            expect(registry.list(ALICE)).to.have.length(1);
            // It can register the very same server on its own, and the two never mix.
            expect(code(() => registry.create(imposter, input()))).to.equal(undefined);
            expect(registry.list(imposter)).to.have.length(1);
            expect(registry.list(ALICE)).to.have.length(1);
            expect(registry.openPrivateKey(ALICE, record.id).length).to.be.greaterThan(100);
        });

        it('does not open a key sealed for another account id or with the old AAD (the AAD is part of the key)', () => {
            const registry = open();
            const mine = registry.create(ALICE, input());
            const theirs = registry.create(ALICE_NEW_ACCOUNT, input());
            const cipher = sealing();
            const [{ private_key: sealedForMe }] = rawRows<{ private_key: string }>('SELECT private_key FROM remote_ssh_hosts WHERE id = ?', mine.id);
            const database = new DatabaseSync(databasePath);
            try {
                // Same login, same host id, only the account id differs: the value must not open.
                database.prepare('UPDATE remote_ssh_hosts SET private_key = ? WHERE id = ?').run(sealedForMe, theirs.id);
            } finally {
                database.close();
            }
            expect(code(() => registry.openPrivateKey(ALICE_NEW_ACCOUNT, theirs.id))).to.equal('invalid-key');
            expect(() => cipher.decrypt(sealedForMe, QaapRemoteSshRegistry.legacyAad('alice', mine.id, 'privateKey'))).to.throw();
            expect(() => cipher.decrypt(sealedForMe, QaapRemoteSshRegistry.aad('alice', 2002, mine.id, 'privateKey'))).to.throw();
            expect(cipher.decrypt(sealedForMe, QaapRemoteSshRegistry.aad('alice', 1001, mine.id, 'privateKey'))).to.contain('OPENSSH PRIVATE KEY');
            // A row written back with the old AAD after the id was set is not accepted either.
            const database2 = new DatabaseSync(databasePath);
            try {
                const oldStyle = cipher.encrypt('x', QaapRemoteSshRegistry.legacyAad('alice', mine.id, 'privateKey'));
                database2.prepare('UPDATE remote_ssh_hosts SET private_key = ? WHERE id = ?').run(oldStyle, mine.id);
            } finally {
                database2.close();
            }
            expect(code(() => registry.openPrivateKey(ALICE, mine.id))).to.equal('invalid-key');
        });

        describe('one-time adoption of the servers F2a stored by login', () => {
            it('gives them to the first account that arrives with an id: re-sealed with the new AAD, id written, key intact', () => {
                const plain = seedF2a([
                    { login: 'alice', id: HOST_ID, host: 'one.example.com' },
                    { login: 'alice', id: HOST_ID_2, host: 'two.example.com' },
                    { login: 'bob', id: '33333333-3333-4333-8333-333333333333', host: 'b.example.com' },
                ]);
                const registry = open();
                const list = registry.list(ALICE_CASED);
                expect(list.map(record => record.id).sort()).to.deep.equal([HOST_ID, HOST_ID_2]);
                expect(list.every(record => record.ownerGithubId === 1001)).to.equal(true);
                expect(registry.openPrivateKey(ALICE, HOST_ID).toString('utf8')).to.equal(plain.get(HOST_ID));
                expect(registry.openPrivateKey(ALICE, HOST_ID_2).toString('utf8')).to.equal(plain.get(HOST_ID_2));
                const cipher = sealing();
                const [row] = rawRows<{ owner_github_id: number; private_key: string }>('SELECT owner_github_id, private_key FROM remote_ssh_hosts WHERE id = ?', HOST_ID);
                expect(row.owner_github_id).to.equal(1001);
                expect(cipher.decrypt(row.private_key, QaapRemoteSshRegistry.aad('alice', 1001, HOST_ID, 'privateKey'))).to.equal(plain.get(HOST_ID));
                expect(() => cipher.decrypt(row.private_key, QaapRemoteSshRegistry.legacyAad('alice', HOST_ID, 'privateKey'))).to.throw();
                // Another login is untouched until its own owner shows up.
                const [other] = rawRows<{ owner_github_id: number | null }>('SELECT owner_github_id FROM remote_ssh_hosts WHERE owner = ?', 'bob');
                expect(other.owner_github_id).to.equal(null);
            });

            it('happens once: a different account id for the same login gets nothing afterwards', () => {
                const plain = seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com' }]);
                const registry = open();
                expect(registry.list(ALICE)).to.have.length(1);
                expect(registry.list(ALICE_NEW_ACCOUNT)).to.have.length(0);
                expect(registry.get(ALICE_NEW_ACCOUNT, HOST_ID)).to.equal(undefined);
                expect(code(() => registry.openPrivateKey(ALICE_NEW_ACCOUNT, HOST_ID))).to.equal('not-found');
                expect(rawRows<{ owner_github_id: number }>('SELECT owner_github_id FROM remote_ssh_hosts WHERE id = ?', HOST_ID)[0].owner_github_id).to.equal(1001);
                expect(registry.openPrivateKey(ALICE, HOST_ID).toString('utf8')).to.equal(plain.get(HOST_ID));
            });

            it('belongs to whoever comes first, even if it is the new account (an old login never inherits later)', () => {
                seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com' }]);
                const registry = open();
                expect(registry.list(ALICE_NEW_ACCOUNT)).to.have.length(1);
                expect(registry.list(ALICE)).to.have.length(0);
            });

            it('is not triggered by a session without an id, and nothing is claimed', () => {
                seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com' }]);
                const registry = open();
                expect(code(() => registry.list({ login: 'alice' }))).to.equal('github-id-required');
                expect(rawRows<{ owner_github_id: number | null }>('SELECT owner_github_id FROM remote_ssh_hosts')[0].owner_github_id).to.equal(null);
            });

            it('rolls back completely when it fails midway (nothing half-adopted)', () => {
                seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com' }, { login: 'alice', id: HOST_ID_2, host: 'two.example.com' }]);
                const registry = open();
                const cipher = (registry as unknown as { cipher: QaapSecretCipher }).cipher;
                const encrypt = cipher.encrypt.bind(cipher);
                let calls = 0;
                cipher.encrypt = (plain: string, aad?: string): string => {
                    if (++calls === 2) {
                        throw new Error('disk full');
                    }
                    return encrypt(plain, aad);
                };
                expect(() => registry.list(ALICE)).to.throw();
                expect(rawRows<{ owner_github_id: number | null }>('SELECT owner_github_id FROM remote_ssh_hosts').map(row => row.owner_github_id)).to.deep.equal([null, null]);
                cipher.encrypt = encrypt;
                expect(registry.list(ALICE)).to.have.length(2);
            });

            it('claims a key that no longer opens but keeps it unreadable (invalid-key) instead of guessing', () => {
                seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com', sealWith: sealing(`k9:${Buffer.alloc(32, 9).toString('base64')}`) }]);
                const registry = open();
                expect(registry.list(ALICE)).to.have.length(1);
                expect(code(() => registry.openPrivateKey(ALICE, HOST_ID))).to.equal('invalid-key');
                // The owner can replace it.
                expect(code(() => registry.regenerateKey(ALICE, HOST_ID))).to.equal(undefined);
                expect(registry.openPrivateKey(ALICE, HOST_ID).length).to.be.greaterThan(100);
            });
        });

        describe('schema migration', () => {
            const migrations = (): number[] => rawRows<{ version: number }>('SELECT version FROM remote_ssh_migrations ORDER BY version').map(row => row.version);
            const columns = (): string[] => rawRows<{ name: string }>('PRAGMA table_info(remote_ssh_hosts)').map(row => row.name);

            it('rebuilds an F2a table once, keeps every row, records the version and is idempotent', () => {
                seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com' }]);
                expect(columns()).to.not.include('owner_github_id');
                open();
                expect(columns()).to.include('owner_github_id');
                expect(migrations()).to.deep.equal([1]);
                expect(rawRows('SELECT id FROM remote_ssh_hosts')).to.have.length(1);
                expect(rawRows('SELECT name FROM sqlite_master WHERE name = ?', 'remote_ssh_hosts_before_github_id')).to.have.length(0);
                connections.closeAll();
                open();
                expect(migrations()).to.deep.equal([1]);
                expect(rawRows('SELECT id FROM remote_ssh_hosts')).to.have.length(1);
            });

            it('only records the version on a new database, and leaves the shared user_version alone', () => {
                open();
                expect(migrations()).to.deep.equal([1]);
                expect(columns()).to.include('owner_github_id');
                // `user_version` belongs to the shared Qaap store migrations, which stamp every file they open.
                expect(rawRows<{ user_version: number }>('PRAGMA user_version')[0].user_version).to.equal(QAAP_SQLITE_SCHEMA_VERSION);
            });

            it('refuses to let a login-only duplicate in after the rebuild (unique per account)', () => {
                seedF2a([{ login: 'alice', id: HOST_ID, host: 'one.example.com' }]);
                const registry = open();
                expect(code(() => registry.create(ALICE, input({ host: 'one.example.com' })))).to.equal('host-exists');
            });
        });
    });
});
