// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { KeyStoreService } from '@theia/core/lib/common/key-store';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QAAP_ENV_VARS_MAX_PER_SCOPE, QAAP_ENV_VARS_VALUE_MAX_BYTES } from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { QaapHarnessEnvSecretStore } from '../qaap-harness-env-secret-store';
import { QaapEnvVarStore, QaapEnvVarStoreError, QaapEnvVarStoreErrorCode } from './qaap-env-var-store';

/** One registry per spec file: every registry installs its own process exit hook. */
const connections = new QaapSqliteConnectionRegistry();

const SECRET = 'sk-env-7f3c1d9e-never-listed';
const PROJECT = 'github:acme/web';

/** In-memory OS credential store. */
class FakeKeyStore implements KeyStoreService {
    readonly entries = new Map<string, string>();
    async setPassword(service: string, account: string, password: string): Promise<void> { this.entries.set(`${service}|${account}`, password); }
    async getPassword(service: string, account: string): Promise<string | undefined> { return this.entries.get(`${service}|${account}`); }
    async deletePassword(service: string, account: string): Promise<boolean> { return this.entries.delete(`${service}|${account}`); }
    async findPassword(): Promise<string | undefined> { return undefined; }
    async findCredentials(): Promise<Array<{ account: string, password: string }>> { return []; }
    async keys(service: string): Promise<string[]> {
        return [...this.entries.keys()].filter(key => key.startsWith(`${service}|`)).map(key => key.slice(service.length + 1));
    }
}

async function codeOf(work: Promise<unknown> | (() => unknown)): Promise<QaapEnvVarStoreErrorCode | 'no-error'> {
    try {
        await (typeof work === 'function' ? work() : work);
        return 'no-error';
    } catch (error) {
        if (error instanceof QaapEnvVarStoreError) {
            return error.code;
        }
        throw error;
    }
}

describe('QaapEnvVarStore', () => {
    let dir: string;
    let databasePath: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-env-vars-'));
        databasePath = path.join(dir, 'env-vars.sqlite');
    });

    afterEach(() => {
        connections.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const sealedStore = (options: { keys?: boolean; requireEncryption?: boolean } = {}): QaapEnvVarStore => new QaapEnvVarStore().configure({
        databasePath,
        connections,
        mode: 'sealed',
        requireEncryption: options.requireEncryption ?? true,
        cipher: new QaapSecretCipher(options.keys === false ? [] : [{ kid: 'k1', key: randomBytes(32) }]),
    });

    const rawRows = (): Array<{ owner: string; scope: string; name: string; sealed: string | null }> =>
        connections.acquire(databasePath).prepare('SELECT owner, scope, name, sealed FROM user_env_vars ORDER BY owner, scope, name').all() as never;

    describe('sealed mode (hosted, tenant and SSH backends)', () => {
        it('creates, lists sorted by name, and never returns a value', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'ZED', value: SECRET });
            await store.upsert('alice', { scope: 'all', name: 'alpha', value: 'two' });
            const list = store.list('alice', 'all');
            expect(list.map(entry => entry.name)).to.deep.equal(['ZED', 'alpha']);
            expect(list.every(entry => entry.hasValue === true && entry.scope === 'all' && entry.updatedAt > 0)).to.equal(true);
            expect(JSON.stringify(list)).to.not.contain(SECRET);
            expect(Object.keys(list[0]).sort()).to.deep.equal(['hasValue', 'name', 'scope', 'updatedAt']);
        });

        it('stores the value sealed (AES-256-GCM), never as plain text', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'TOKEN', value: SECRET });
            const [row] = rawRows();
            expect(row.sealed).to.match(/^qaapenc:v1:k1:/);
            expect(JSON.stringify(rawRows())).to.not.contain(SECRET);
            expect(fs.readFileSync(databasePath).includes(Buffer.from(SECRET))).to.equal(false);
            expect(await store.resolve('alice', undefined)).to.deep.equal({ TOKEN: SECRET });
        });

        it('refuses to store anything without QAAP_SECRETS_KEYS when encryption is required', async () => {
            const store = sealedStore({ keys: false });
            expect(await codeOf(store.upsert('alice', { scope: 'all', name: 'TOKEN', value: SECRET }))).to.equal('encryption-unavailable');
            expect(rawRows()).to.deep.equal([]);
        });

        it('keeps one owner\'s variables away from another owner', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'MY_VAR', value: 'alice-value' });
            await store.upsert('bob', { scope: 'all', name: 'BOB_ONLY', value: 'bob-value' });
            expect(store.list('bob', 'all').map(entry => entry.name)).to.deep.equal(['BOB_ONLY']);
            expect(await store.resolve('bob', undefined)).to.deep.equal({ BOB_ONLY: 'bob-value' });
            expect(await store.resolve('alice', undefined)).to.deep.equal({ MY_VAR: 'alice-value' });
            expect(await store.remove('bob', 'all', 'MY_VAR')).to.equal(false);
            expect(store.list('alice', 'all')).to.have.length(1);
        });

        it('does not open a row copied to another owner (the sealed value is bound to its owner)', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'MY_VAR', value: SECRET });
            connections.acquire(databasePath).prepare("UPDATE user_env_vars SET owner = 'mallory'").run();
            const originalWarn = console.warn;
            console.warn = () => undefined;
            try {
                expect(await store.resolve('mallory', undefined)).to.deep.equal({});
            } finally {
                console.warn = originalWarn;
            }
        });

        it('overrides `all` with the project value of the same name and keeps other projects out', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'API_URL', value: 'https://all' });
            await store.upsert('alice', { scope: 'all', name: 'SHARED', value: 'shared' });
            await store.upsert('alice', { scope: PROJECT, name: 'API_URL', value: 'https://project' });
            await store.upsert('alice', { scope: 'github:acme/other', name: 'OTHER_ONLY', value: 'other' });
            expect(await store.resolve('alice', PROJECT)).to.deep.equal({ API_URL: 'https://project', SHARED: 'shared' });
            expect(await store.resolve('alice', 'github:acme/other')).to.deep.equal({ API_URL: 'https://all', SHARED: 'shared', OTHER_ONLY: 'other' });
            expect(await store.resolve('alice', undefined)).to.deep.equal({ API_URL: 'https://all', SHARED: 'shared' });
        });

        it('replaces a value, and renames a variable keeping its value unless a new one is given', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'OLD_NAME', value: 'v1' });
            await store.upsert('alice', { scope: 'all', name: 'OLD_NAME', value: 'v2', renameFrom: 'OLD_NAME' });
            expect(await store.resolve('alice', undefined)).to.deep.equal({ OLD_NAME: 'v2' });
            await store.upsert('alice', { scope: 'all', name: 'NEW_NAME', renameFrom: 'OLD_NAME' });
            expect(await store.resolve('alice', undefined)).to.deep.equal({ NEW_NAME: 'v2' });
            await store.upsert('alice', { scope: 'all', name: 'THIRD', renameFrom: 'NEW_NAME', value: 'v3' });
            expect(await store.resolve('alice', undefined)).to.deep.equal({ THIRD: 'v3' });
            expect(rawRows().map(row => row.name)).to.deep.equal(['THIRD']);
        });

        it('refuses a rename onto an existing name and an edit of a missing one', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'A', value: '1' });
            await store.upsert('alice', { scope: 'all', name: 'B', value: '2' });
            expect(await codeOf(store.upsert('alice', { scope: 'all', name: 'B', renameFrom: 'A' }))).to.equal('name-taken');
            expect(await codeOf(store.upsert('alice', { scope: 'all', name: 'C', renameFrom: 'MISSING' }))).to.equal('not-found');
            expect(await codeOf(store.upsert('alice', { scope: 'all', name: 'NEW_ONE' }))).to.equal('value-required');
            expect(await store.resolve('alice', undefined)).to.deep.equal({ A: '1', B: '2' });
        });

        it('validates names, scopes and values with stable codes', async () => {
            const store = sealedStore();
            const upsert = (name: string, value: string, scope = 'all'): Promise<unknown> => store.upsert('alice', { scope, name, value });
            expect(await codeOf(upsert('1BAD', 'x'))).to.equal('invalid-name');
            expect(await codeOf(upsert('PATH', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('NODE_OPTIONS', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('LD_PRELOAD', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('DYLD_INSERT_LIBRARIES', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('QAAP_ANYTHING', 'x'))).to.equal('reserved-name');
            // Operator/provider credentials the runner strips from agent environments.
            expect(await codeOf(upsert('OPENAI_API_KEY', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('anthropic_api_key', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('AWS_SECRET_ACCESS_KEY', 'x'))).to.equal('reserved-name');
            expect(await codeOf(upsert('MY_VAR', 'x', 'github:Acme/Web'))).to.equal('invalid-scope');
            expect(await codeOf(upsert('MY_VAR', 'x', '/some/path'))).to.equal('invalid-scope');
            expect(await codeOf(upsert('MY_VAR', 'a\0b'))).to.equal('invalid-value');
            expect(await codeOf(upsert('MY_VAR', 'x'.repeat(QAAP_ENV_VARS_VALUE_MAX_BYTES + 1)))).to.equal('value-too-large');
            expect(await codeOf(upsert('MY_VAR', 'é'.repeat(QAAP_ENV_VARS_VALUE_MAX_BYTES / 2 + 1)))).to.equal('value-too-large');
            expect(await codeOf(upsert('MY_VAR', 'x'.repeat(QAAP_ENV_VARS_VALUE_MAX_BYTES)))).to.equal('no-error');
        });

        it('allows 100 variables per scope and refuses the 101st, but still lets one be replaced', async function (): Promise<void> {
            // 101 committed SQLite writes, each one fsync-bound: slower than the 2 s default on Windows runners.
            this.timeout(10_000);
            const store = sealedStore();
            for (let index = 0; index < QAAP_ENV_VARS_MAX_PER_SCOPE; index++) {
                await store.upsert('alice', { scope: 'all', name: `VAR_${index}`, value: String(index) });
            }
            expect(await codeOf(store.upsert('alice', { scope: 'all', name: 'ONE_TOO_MANY', value: 'x' }))).to.equal('limit-reached');
            expect(await codeOf(store.upsert('alice', { scope: 'all', name: 'VAR_7', value: 'replaced' }))).to.equal('no-error');
            // The limit is per scope.
            expect(await codeOf(store.upsert('alice', { scope: PROJECT, name: 'ONE_TOO_MANY', value: 'x' }))).to.equal('no-error');
            expect(store.list('alice', 'all')).to.have.length(QAAP_ENV_VARS_MAX_PER_SCOPE);
        });

        it('deletes a variable and reports an unknown one', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'GONE', value: 'x' });
            expect(await store.remove('alice', 'all', 'GONE')).to.equal(true);
            expect(await store.remove('alice', 'all', 'GONE')).to.equal(false);
            expect(store.list('alice', 'all')).to.deep.equal([]);
        });

        it('classifies an import as new / overwrite / refused without storing, then applies it', async () => {
            const store = sealedStore();
            await store.upsert('alice', { scope: 'all', name: 'EXISTING', value: 'old' });
            const entries = [
                { name: 'EXISTING', value: 'new-value', line: 1 },
                { name: 'FRESH', value: 'x', line: 2 },
                { name: 'PATH', value: '/evil', line: 3 },
                { name: '9bad', value: 'x', line: 4 },
                { name: 'HUGE', value: 'x'.repeat(QAAP_ENV_VARS_VALUE_MAX_BYTES + 1), line: 5 },
            ];
            const preview = store.classifyImport('alice', 'all', entries);
            expect(preview.map(entry => [entry.name, entry.status])).to.deep.equal([
                ['EXISTING', 'overwrite'], ['FRESH', 'new'], ['PATH', 'reserved'], ['9bad', 'invalid'], ['HUGE', 'too-large'],
            ]);
            expect(await store.resolve('alice', undefined)).to.deep.equal({ EXISTING: 'old' });
            await store.applyImport('alice', 'all', entries);
            expect(await store.resolve('alice', undefined)).to.deep.equal({ EXISTING: 'new-value', FRESH: 'x' });
        });

        it('marks the entries past the per-scope limit as over-limit', async () => {
            const store = sealedStore();
            const entries = Array.from({ length: QAAP_ENV_VARS_MAX_PER_SCOPE + 2 }, (_, index) => ({ name: `V_${index}`, value: 'x', line: index + 1 }));
            const statuses = store.classifyImport('alice', 'all', entries).map(entry => entry.status);
            expect(statuses.filter(status => status === 'new')).to.have.length(QAAP_ENV_VARS_MAX_PER_SCOPE);
            expect(statuses.slice(-2)).to.deep.equal(['over-limit', 'over-limit']);
        });

        it('has no owner on a hosted backend without a login, and a local `_dev` owner elsewhere', () => {
            expect(QaapEnvVarStore.normalizeOwner('  Alice ')).to.equal('alice');
            expect(QaapEnvVarStore.normalizeOwner(undefined, { QAAP_CLOUD_MODE: 'hosted' } as NodeJS.ProcessEnv)).to.equal(undefined);
            expect(QaapEnvVarStore.normalizeOwner(undefined, {} as NodeJS.ProcessEnv)).to.equal('_dev');
        });
    });

    describe('keychain mode (desktop app)', () => {
        function keychainStore(keyStore: KeyStoreService | undefined): { store: QaapEnvVarStore; secretsFile: string } {
            const secretsFile = path.join(dir, 'secrets.json');
            const secrets = new QaapHarnessEnvSecretStore();
            Object.assign(secrets, { keyStore, filePath: secretsFile });
            const store = new QaapEnvVarStore().configure({ databasePath, connections, mode: 'keychain', requireEncryption: false });
            Object.assign(store, { secrets });
            return { store, secretsFile };
        }

        it('keeps the value in the OS credential store and only names in SQLite', async () => {
            const keyStore = new FakeKeyStore();
            const { store } = keychainStore(keyStore);
            await store.upsert('alice', { scope: PROJECT, name: 'DB_URL', value: SECRET });
            expect([...keyStore.entries.values()]).to.deep.equal([SECRET]);
            expect([...keyStore.entries.keys()][0]).to.contain('envvars:alice:github:acme/web/DB_URL');
            expect(rawRows()).to.deep.equal([{ owner: 'alice', scope: PROJECT, name: 'DB_URL', sealed: null }]);
            expect(fs.readFileSync(databasePath).includes(Buffer.from(SECRET))).to.equal(false);
            expect(await store.resolve('alice', PROJECT)).to.deep.equal({ DB_URL: SECRET });
            expect(await store.resolve('bob', PROJECT)).to.deep.equal({});
        });

        it('moves the value with a rename and removes it with a delete', async () => {
            const keyStore = new FakeKeyStore();
            const { store } = keychainStore(keyStore);
            await store.upsert('alice', { scope: 'all', name: 'FIRST', value: SECRET });
            await store.upsert('alice', { scope: 'all', name: 'SECOND', renameFrom: 'FIRST' });
            expect(keyStore.entries.size).to.equal(1);
            expect(await store.resolve('alice', undefined)).to.deep.equal({ SECOND: SECRET });
            await store.remove('alice', 'all', 'SECOND');
            expect(keyStore.entries.size).to.equal(0);
        });

        it('falls back to the 0600 file when the credential store is not available', async () => {
            const { store, secretsFile } = keychainStore(undefined);
            await store.upsert('alice', { scope: 'all', name: 'TOKEN', value: SECRET });
            expect(fs.existsSync(secretsFile)).to.equal(true);
            if (process.platform !== 'win32') {
                expect(fs.statSync(secretsFile).mode & 0o777).to.equal(0o600);
            }
            expect(rawRows()[0].sealed).to.equal(null);
            expect(await store.resolve('alice', undefined)).to.deep.equal({ TOKEN: SECRET });
        });

        it('uses the keychain on the local desktop app and sealed rows elsewhere by default', () => {
            const saved = { QAAP_DESKTOP: process.env.QAAP_DESKTOP, QAAP_CLOUD_MODE: process.env.QAAP_CLOUD_MODE };
            try {
                process.env.QAAP_DESKTOP = '1';
                delete process.env.QAAP_CLOUD_MODE;
                expect(new QaapEnvVarStore().usesKeychain()).to.equal(true);
                delete process.env.QAAP_DESKTOP;
                expect(new QaapEnvVarStore().usesKeychain()).to.equal(false);
            } finally {
                for (const [key, value] of Object.entries(saved)) {
                    if (value === undefined) {
                        delete process.env[key];
                    } else {
                        process.env[key] = value;
                    }
                }
            }
        });
    });
});
