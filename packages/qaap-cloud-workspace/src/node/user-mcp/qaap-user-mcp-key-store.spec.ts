// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { MCP_OAUTH_KEYSTORE_SERVICE, mcpOAuthAccount } from '@theia/ai-mcp/lib/node/mcp-oauth-keystore';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapUserMcpKeyStore } from './qaap-user-mcp-key-store';
import { QaapUserMcpRegistry, QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

const KEY_1 = Buffer.alloc(32, 1).toString('base64');
const KEY_2 = Buffer.alloc(32, 2).toString('base64');
const SCOPE = 'https://mcp.api.wajo.ai/fo';
const TOKENS = JSON.stringify({ access_token: 'at-secret-1', refresh_token: 'rt-secret-1', expires_in: 3600, saved_at: 1 });

describe('QaapUserMcpKeyStore', () => {
    let tmpDir: string;
    let databasePath: string;
    let connections: QaapSqliteConnectionRegistry;

    const cipher = (keys = `k1:${KEY_1}`): QaapSecretCipher => new QaapSecretCipher(parseQaapSecretKeys(keys));
    const open = (secretCipher: QaapSecretCipher = cipher()): QaapUserMcpRegistry =>
        new QaapUserMcpRegistry({ databasePath, cipher: secretCipher, connections });
    const rawRows = <T>(sql: string, ...params: Array<string | number>): T[] => {
        const database = new DatabaseSync(databasePath, { readOnly: true });
        try {
            return database.prepare(sql).all(...params) as unknown as T[];
        } finally {
            database.close();
        }
    };
    const rawWrite = (sql: string, ...params: Array<string | number>): void => {
        const database = new DatabaseSync(databasePath);
        try {
            // The tests tamper with rows on purpose, including keys the schema would otherwise protect.
            database.exec('PRAGMA foreign_keys = OFF');
            database.prepare(sql).run(...params);
        } finally {
            database.close();
        }
    };
    /** The account the upstream provider derives for a server named after its registry id. */
    const account = (serverId: string, key: string): string => mcpOAuthAccount(serverId, SCOPE, key);
    const addServer = (registry: QaapUserMcpRegistry, owner: string, alias: string): string =>
        registry.create(owner, { alias, name: alias, target: SCOPE }).id;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-keys-'));
        databasePath = path.join(tmpDir, 'user-mcp.sqlite');
        connections = QaapSqliteConnectionRegistry.shared;
    });

    afterEach(() => {
        connections.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('round-trips a credential through the KeyStoreService contract', async () => {
        const registry = open();
        const id = addServer(registry, 'alice', 'fo');
        const store = new QaapUserMcpKeyStore(registry, 'Alice');
        await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'client'), '{"client_id":"c"}');
        expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(TOKENS);
        expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'missing'))).to.equal(undefined);
        expect((await store.keys(MCP_OAUTH_KEYSTORE_SERVICE)).sort()).to.deep.equal([account(id, 'client'), account(id, 'tokens')].sort());
        expect((await store.findCredentials(MCP_OAUTH_KEYSTORE_SERVICE)).find(entry => entry.account === account(id, 'tokens'))?.password).to.equal(TOKENS);
        expect(await store.findPassword(MCP_OAUTH_KEYSTORE_SERVICE)).to.be.a('string');
        expect(await store.findPassword('another-service')).to.equal(undefined);
        // Overwrite replaces the value instead of adding a row.
        await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), '{"access_token":"new"}');
        expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal('{"access_token":"new"}');
        expect(await store.keys(MCP_OAUTH_KEYSTORE_SERVICE)).to.have.length(2);
        expect(await store.deletePassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(true);
        expect(await store.deletePassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(false);
    });

    it('stores only sealed values: a SELECT shows no token', async () => {
        const registry = open();
        const id = addServer(registry, 'alice', 'fo');
        await new QaapUserMcpKeyStore(registry, 'alice').setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        const rows = rawRows<{ value: string }>('SELECT value FROM user_mcp_oauth');
        expect(rows).to.have.length(1);
        expect(rows[0].value).to.match(/^qaapenc:v1:k1:/);
        const dump = JSON.stringify(rawRows('SELECT * FROM user_mcp_oauth'));
        expect(dump).not.to.contain('at-secret-1');
        expect(dump).not.to.contain('rt-secret-1');
    });

    it('keeps credentials across a new registry instance and connection (the restart case)', async () => {
        const id = addServer(open(), 'alice', 'fo');
        await new QaapUserMcpKeyStore(open(), 'alice').setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        connections.closeUnder(tmpDir);
        const afterRestart = new QaapUserMcpKeyStore(
            new QaapUserMcpRegistry({ databasePath, cipher: cipher(), connections }),
            'alice',
        );
        expect(await afterRestart.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(TOKENS);
    });

    describe('AAD binds a value to login, server and key', () => {
        it('does not open a value copied to another server of the same user', async () => {
            const registry = open();
            const first = addServer(registry, 'alice', 'one');
            const second = addServer(registry, 'alice', 'two');
            const store = new QaapUserMcpKeyStore(registry, 'alice');
            await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(first, 'tokens'), TOKENS);
            const [row] = rawRows<{ value: string }>('SELECT value FROM user_mcp_oauth WHERE server_id = ?', first);
            // Same sealed bytes, but filed under the second server (and its own account name).
            rawWrite('INSERT INTO user_mcp_oauth (owner, server_id, store_key, value, updated_at) VALUES (?, ?, ?, ?, ?)',
                'alice', second, `${encodeURIComponent(MCP_OAUTH_KEYSTORE_SERVICE)}:${encodeURIComponent(account(second, 'tokens'))}`, row.value, 1);
            expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(first, 'tokens'))).to.equal(TOKENS);
            const warnings: unknown[] = [];
            const originalWarn = console.warn;
            console.warn = (...args: unknown[]): void => { warnings.push(args); };
            try {
                expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(second, 'tokens'))).to.equal(undefined);
            } finally {
                console.warn = originalWarn;
            }
            expect(warnings).to.have.length(1);
            expect(JSON.stringify(warnings)).not.to.contain('at-secret-1');
        });

        it('does not open a value moved to another login', async () => {
            const registry = open();
            const id = addServer(registry, 'alice', 'fo');
            await new QaapUserMcpKeyStore(registry, 'alice').setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
            rawWrite('UPDATE user_mcp_servers SET owner = ? WHERE id = ?', 'mallory', id);
            rawWrite('UPDATE user_mcp_oauth SET owner = ? WHERE server_id = ?', 'mallory', id);
            const mallory = new QaapUserMcpKeyStore(registry, 'mallory');
            const originalWarn = console.warn;
            console.warn = (): void => undefined;
            try {
                expect(await mallory.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(undefined);
            } finally {
                console.warn = originalWarn;
            }
        });

        it('does not open a value stored under another key of the same server', async () => {
            const registry = open();
            const id = addServer(registry, 'alice', 'fo');
            const store = new QaapUserMcpKeyStore(registry, 'alice');
            await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
            const renamed = `${encodeURIComponent(MCP_OAUTH_KEYSTORE_SERVICE)}:${encodeURIComponent(account(id, 'client'))}`;
            rawWrite('UPDATE user_mcp_oauth SET store_key = ?', renamed);
            const originalWarn = console.warn;
            console.warn = (): void => undefined;
            try {
                expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'client'))).to.equal(undefined);
            } finally {
                console.warn = originalWarn;
            }
        });

        it('treats a credential whose sealing key was removed as signed out, and a restored key reads it again', async () => {
            const registry = open();
            const id = addServer(registry, 'alice', 'fo');
            await new QaapUserMcpKeyStore(registry, 'alice').setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
            const originalWarn = console.warn;
            console.warn = (): void => undefined;
            try {
                const rotatedOut = new QaapUserMcpKeyStore(open(cipher(`k2:${KEY_2}`)), 'alice');
                expect(await rotatedOut.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(undefined);
                expect(await rotatedOut.findCredentials(MCP_OAUTH_KEYSTORE_SERVICE)).to.deep.equal([]);
            } finally {
                console.warn = originalWarn;
            }
            const restored = new QaapUserMcpKeyStore(open(cipher(`k2:${KEY_2},k1:${KEY_1}`)), 'alice');
            expect(await restored.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(TOKENS);
        });
    });

    it('isolates owners: no reads, listings or deletes across logins', async () => {
        const registry = open();
        const aliceServer = addServer(registry, 'alice', 'fo');
        const bobServer = addServer(registry, 'bob', 'fo');
        const alice = new QaapUserMcpKeyStore(registry, 'alice');
        const bob = new QaapUserMcpKeyStore(registry, 'bob');
        await alice.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(aliceServer, 'tokens'), 'alice-tokens');
        await bob.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(bobServer, 'tokens'), 'bob-tokens');
        expect(await bob.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(aliceServer, 'tokens'))).to.equal(undefined);
        expect(await bob.keys(MCP_OAUTH_KEYSTORE_SERVICE)).to.deep.equal([account(bobServer, 'tokens')]);
        expect(await bob.deletePassword(MCP_OAUTH_KEYSTORE_SERVICE, account(aliceServer, 'tokens'))).to.equal(false);
        expect(await alice.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(aliceServer, 'tokens'))).to.equal('alice-tokens');
        // Writing under a server id of another owner is refused, not silently attached to it.
        let code: unknown;
        try {
            await bob.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(aliceServer, 'tokens'), 'planted');
        } catch (error) {
            code = (error as QaapUserMcpRegistryError).code;
        }
        expect(code).to.equal('not-found');
        expect(await alice.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(aliceServer, 'tokens'))).to.equal('alice-tokens');
    });

    it('rejects an account that names no registered server', async () => {
        const store = new QaapUserMcpKeyStore(open(), 'alice');
        let code: unknown;
        try {
            await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account('00000000-0000-0000-0000-000000000000', 'tokens'), TOKENS);
        } catch (error) {
            code = (error as QaapUserMcpRegistryError).code;
        }
        expect(code).to.equal('not-found');
        let emptyCode: unknown;
        try {
            await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, ':scope:tokens', TOKENS);
        } catch (error) {
            emptyCode = (error as QaapUserMcpRegistryError).code;
        }
        expect(emptyCode).to.equal('invalid-input');
    });

    it('requires an owner', () => {
        expect(() => new QaapUserMcpKeyStore(open(), '  ')).to.throw(QaapUserMcpRegistryError).with.property('code', 'invalid-owner');
    });

    it('drops the credentials when the server is removed or moved to another URL', async () => {
        const registry = open();
        const id = addServer(registry, 'alice', 'fo');
        const store = new QaapUserMcpKeyStore(registry, 'alice');
        await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        registry.update('alice', id, { name: 'Renamed' });
        expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(TOKENS);
        registry.update('alice', id, { target: 'https://elsewhere.example.com/mcp' });
        expect(await store.keys(MCP_OAUTH_KEYSTORE_SERVICE)).to.deep.equal([]);
        await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        registry.remove('alice', id);
        expect(rawRows('SELECT * FROM user_mcp_oauth')).to.deep.equal([]);
    });

    it('drops the credentials when the OAuth client, authorization server, resource or scopes change', async () => {
        const registry = open();
        const id = registry.create('alice', {
            alias: 'fo', name: 'Fo', target: SCOPE,
            oauth: { clientId: 'client-a', clientSecret: 'secret-a', scopes: ['mcp', 'read'], authorizationServer: 'https://auth.example.com' },
        }).id;
        const store = new QaapUserMcpKeyStore(registry, 'alice');
        const signIn = (): Promise<void> => store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        const signedIn = async (): Promise<boolean> => (await store.keys(MCP_OAUTH_KEYSTORE_SERVICE)).length > 0;
        const base = { clientId: 'client-a', scopes: ['mcp', 'read'], authorizationServer: 'https://auth.example.com' };

        await signIn();
        // Same grant: a rotated secret or the same scopes in another order keep the session.
        registry.update('alice', id, { oauth: { ...base, clientSecret: 'secret-b', scopes: ['read', 'mcp'] } });
        expect(await signedIn()).to.equal(true);

        for (const changed of [
            { ...base, clientId: 'client-b' },
            { ...base, authorizationServer: 'https://other-auth.example.com' },
            { ...base, resource: 'https://mcp.example.com/other' },
            { ...base, scopes: ['mcp', 'write'] },
        ]) {
            await signIn();
            registry.update('alice', id, { oauth: changed });
            expect(await signedIn(), JSON.stringify(changed)).to.equal(false);
            registry.update('alice', id, { oauth: base });
        }
    });

    it('works without QAAP_SECRETS_KEYS (plain text at rest, like the other Qaap stores)', async () => {
        const registry = open(new QaapSecretCipher([]));
        const id = addServer(registry, 'alice', 'fo');
        const store = new QaapUserMcpKeyStore(registry, 'alice');
        await store.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'), TOKENS);
        expect(await store.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account(id, 'tokens'))).to.equal(TOKENS);
        expect(rawRows<{ value: string }>('SELECT value FROM user_mcp_oauth')[0].value).to.equal(TOKENS);
    });

    describe('revoke', () => {
        it('turns a store into a no-op that finds nothing, so a late write cannot undo a sign-out', async () => {
            const registry = open();
            const serverId = addServer(registry, 'alice', 'fo');
            const tokens = account(serverId, 'tokens');
            const live = new QaapUserMcpKeyStore(registry, 'alice');
            await live.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, tokens, TOKENS);
            const stale = new QaapUserMcpKeyStore(registry, 'alice');
            stale.revoke();

            await stale.setPassword(MCP_OAUTH_KEYSTORE_SERVICE, tokens, 'late-write');
            expect(await stale.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, tokens)).to.equal(undefined);
            expect(await stale.deletePassword(MCP_OAUTH_KEYSTORE_SERVICE, tokens)).to.equal(false);
            expect(await stale.findCredentials(MCP_OAUTH_KEYSTORE_SERVICE)).to.deep.equal([]);
            expect(await stale.findPassword(MCP_OAUTH_KEYSTORE_SERVICE)).to.equal(undefined);
            expect(await stale.keys(MCP_OAUTH_KEYSTORE_SERVICE)).to.deep.equal([]);
            // The live store still reads the original value: the revoked one never wrote or deleted anything.
            expect(await live.getPassword(MCP_OAUTH_KEYSTORE_SERVICE, tokens)).to.equal(TOKENS);
        });
    });
});
