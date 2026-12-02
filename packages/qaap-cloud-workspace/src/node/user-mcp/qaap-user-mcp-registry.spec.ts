// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QaapUserMcpRegistry,
    QaapUserMcpRegistryError,
    resolveQaapUserMcpDatabasePath,
} from './qaap-user-mcp-registry';

const KEY_1 = Buffer.alloc(32, 1).toString('base64');
const KEY_2 = Buffer.alloc(32, 2).toString('base64');

describe('QaapUserMcpRegistry', () => {
    let tmpDir: string;
    let databasePath: string;
    let connections: QaapSqliteConnectionRegistry;

    const sealing = (keys = `k1:${KEY_1}`): QaapSecretCipher => new QaapSecretCipher(parseQaapSecretKeys(keys));
    const open = (cipher: QaapSecretCipher = sealing()): QaapUserMcpRegistry =>
        new QaapUserMcpRegistry({ databasePath, cipher, connections });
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
    const fo = {
        alias: 'fo',
        name: 'Fo',
        target: 'https://mcp.api.wajo.ai/fo',
        headers: { Authorization: 'Bearer sk-header-secret' },
        env: { API_KEY: 'sk-env-secret' },
        oauth: { clientId: 'public-client', clientSecret: 'sk-client-secret', scopes: ['mcp'] },
    };

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-'));
        databasePath = path.join(tmpDir, 'user-mcp.sqlite');
        connections = QaapSqliteConnectionRegistry.shared;
    });

    afterEach(() => {
        connections.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('round-trips a server with its secrets and defaults to ask / conversation / enabled', () => {
        const registry = open();
        const created = registry.create('Alice', fo);
        expect(created).to.include({ alias: 'fo', name: 'Fo', transport: 'http', target: fo.target, policy: 'ask', attachMode: 'conversation', enabled: true });
        expect(created.headers).to.deep.equal(fo.headers);
        expect(created.env).to.deep.equal(fo.env);
        expect(created.oauth).to.deep.equal({ clientId: 'public-client', clientSecret: 'sk-client-secret', scopes: ['mcp'] });
        expect(registry.get('alice', created.id)).to.deep.equal(created);
        expect(registry.getByAlias('ALICE', 'fo')?.id).to.equal(created.id);
        expect(registry.list('alice')).to.have.length(1);
    });

    it('caps the servers of one owner and refuses headers that belong to the HTTP transport', () => {
        const registry = open();
        for (const header of ['Host', 'content-length', 'Transfer-Encoding', 'Proxy-Authorization', 'Connection']) {
            expect(() => registry.create('alice', { alias: 'a', name: 'A', target: 'https://a.example.com/mcp', headers: { [header]: 'x' } }), header)
                .to.throw(QaapUserMcpRegistryError);
        }
        for (let n = 0; n < 50; n++) {
            registry.create('alice', { alias: `s${n}`, name: `S${n}`, target: `https://s${n}.example.com/mcp` });
        }
        expect(() => registry.create('alice', { alias: 'extra', name: 'Extra', target: 'https://extra.example.com/mcp' })).to.throw(/At most 50/);
        // Another owner is not affected.
        expect(registry.create('bob', { alias: 'ok', name: 'Ok', target: 'https://ok.example.com/mcp' }).alias).to.equal('ok');
    });

    it('never stores headers, env or the client secret in plain text', () => {
        const registry = open();
        registry.create('alice', fo);
        const [row] = rawRows<{ headers: string; env: string; oauth: string }>('SELECT headers, env, oauth FROM user_mcp_servers');
        expect(row.headers).to.match(/^qaapenc:v1:k1:/);
        expect(row.env).to.match(/^qaapenc:v1:k1:/);
        expect(JSON.parse(row.oauth).clientSecret).to.match(/^qaapenc:v1:k1:/);
        const everything = JSON.stringify(rawRows('SELECT * FROM user_mcp_servers'));
        for (const secret of ['sk-header-secret', 'sk-env-secret', 'sk-client-secret']) {
            expect(everything).not.to.contain(secret);
        }
        // The non-secret client id stays readable for diagnostics.
        expect(row.oauth).to.contain('public-client');
    });

    it('persists across a new instance and connection', () => {
        const id = open().create('alice', fo).id;
        connections.closeUnder(tmpDir);
        const reopened = new QaapUserMcpRegistry({
            databasePath,
            cipher: sealing(),
            connections,
        });
        expect(reopened.get('alice', id)?.headers).to.deep.equal(fo.headers);
        expect(reopened.get('alice', id)?.oauth?.clientSecret).to.equal('sk-client-secret');
    });

    it('does not bump the shared schema version and tolerates repeated schema creation', () => {
        open();
        open();
        const [before] = rawRows<{ user_version: number }>('PRAGMA user_version');
        const shared = rawRows<{ name: string }>('SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name').map(row => row.name);
        expect(shared).to.include.members(['user_mcp_servers', 'user_mcp_oauth', 'qaap_kv']);
        // Created by CREATE TABLE IF NOT EXISTS, not by a migration step: a second open changes nothing.
        open();
        expect(rawRows<{ user_version: number }>('PRAGMA user_version')[0].user_version).to.equal(before.user_version);
    });

    describe('sealed fields are bound to login, server and field', () => {
        it('reports a value moved to another server as unreadable instead of opening it', () => {
            const registry = open();
            const first = registry.create('alice', fo);
            const second = registry.create('alice', { alias: 'other', name: 'Other', target: 'https://example.com/mcp' });
            const [sealedHeaders] = rawRows<{ headers: string }>('SELECT headers FROM user_mcp_servers WHERE id = ?', first.id);
            rawWrite('UPDATE user_mcp_servers SET headers = ? WHERE id = ?', sealedHeaders.headers, second.id);
            const moved = registry.get('alice', second.id)!;
            expect(moved.secretsUnreadable).to.equal(true);
            expect(moved.headers).to.deep.equal({});
            expect(registry.get('alice', first.id)!.secretsUnreadable).to.equal(undefined);
        });

        it('does not open a value moved between fields of one server', () => {
            const registry = open();
            const server = registry.create('alice', fo);
            const [row] = rawRows<{ headers: string }>('SELECT headers FROM user_mcp_servers WHERE id = ?', server.id);
            rawWrite('UPDATE user_mcp_servers SET env = ? WHERE id = ?', row.headers, server.id);
            expect(registry.get('alice', server.id)!.secretsUnreadable).to.equal(true);
        });

        it('does not open a value moved to another login', () => {
            const registry = open();
            const server = registry.create('alice', fo);
            rawWrite('UPDATE user_mcp_servers SET owner = ? WHERE id = ?', 'mallory', server.id);
            expect(registry.get('mallory', server.id)!.secretsUnreadable).to.equal(true);
            expect(registry.get('mallory', server.id)!.headers).to.deep.equal({});
        });

        it('flags a server whose sealing key is gone and keeps the sealed bytes when other fields change', () => {
            const id = open().create('alice', fo).id;
            const rotatedOut = open(sealing(`k2:${KEY_2}`));
            expect(rotatedOut.get('alice', id)!.secretsUnreadable).to.equal(true);
            const [before] = rawRows<{ headers: string; env: string; oauth: string }>('SELECT headers, env, oauth FROM user_mcp_servers');
            const updated = rotatedOut.update('alice', id, { policy: 'allow', enabled: false });
            expect(updated).to.include({ policy: 'allow', enabled: false, secretsUnreadable: true });
            expect(rawRows('SELECT headers, env, oauth FROM user_mcp_servers')[0]).to.deep.equal(before);
            // Restoring the key brings every secret back.
            expect(open(sealing(`k2:${KEY_2},k1:${KEY_1}`)).get('alice', id)!.headers).to.deep.equal(fo.headers);
        });
    });

    describe('aliases', () => {
        it('accepts only 1–8 lower-case letters or digits', () => {
            const registry = open();
            for (const alias of ['', 'Fo', 'has-dash', 'under_score', 'ninechars', 'space x', 'ñ']) {
                expect(() => registry.create('alice', { alias, name: 'X', target: 'https://example.com' }), JSON.stringify(alias))
                    .to.throw(QaapUserMcpRegistryError).with.property('code', 'invalid-alias');
            }
            expect(registry.create('alice', { alias: '8chars12', name: 'X', target: 'https://example.com' }).alias).to.equal('8chars12');
            expect(registry.create('alice', { alias: 'a', name: 'X', target: 'https://example.com' }).alias).to.equal('a');
        });

        it('is unique per owner, not globally', () => {
            const registry = open();
            registry.create('alice', fo);
            expect(() => registry.create('alice', { ...fo, name: 'Again' })).to.throw(QaapUserMcpRegistryError).with.property('code', 'alias-taken');
            expect(registry.create('bob', fo).alias).to.equal('fo');
        });

        it('stays unique on rename and allows keeping the own alias', () => {
            const registry = open();
            const first = registry.create('alice', fo);
            const second = registry.create('alice', { alias: 'two', name: 'Two', target: 'https://example.com' });
            expect(() => registry.update('alice', second.id, { alias: 'fo' })).to.throw(QaapUserMcpRegistryError).with.property('code', 'alias-taken');
            expect(registry.update('alice', first.id, { alias: 'fo', name: 'Fo renamed' }).name).to.equal('Fo renamed');
            expect(registry.update('alice', second.id, { alias: 'three' }).alias).to.equal('three');
        });
    });

    describe('isolation and validation', () => {
        it('never returns or changes another owner\'s servers', () => {
            const registry = open();
            const server = registry.create('alice', fo);
            expect(registry.list('bob')).to.deep.equal([]);
            expect(registry.get('bob', server.id)).to.equal(undefined);
            expect(() => registry.update('bob', server.id, { name: 'Hijack' })).to.throw(QaapUserMcpRegistryError).with.property('code', 'not-found');
            expect(registry.remove('bob', server.id)).to.equal(false);
            expect(registry.get('alice', server.id)!.name).to.equal('Fo');
        });

        it('requires an owner', () => {
            const registry = open();
            for (const login of ['', '   ']) {
                expect(() => registry.list(login)).to.throw(QaapUserMcpRegistryError).with.property('code', 'invalid-owner');
            }
        });

        it('rejects malformed targets, headers and env without echoing values', () => {
            const registry = open();
            const base = { alias: 'x', name: 'X' };
            const code = (input: Record<string, unknown>): unknown => {
                try {
                    registry.create('alice', { ...base, target: 'https://example.com', ...input });
                    return undefined;
                } catch (error) {
                    return (error as QaapUserMcpRegistryError).code;
                }
            };
            expect(code({ target: 'not a url' })).to.equal('invalid-input');
            expect(code({ target: 'ftp://example.com' })).to.equal('invalid-input');
            expect(code({ target: 'https://user:pass@example.com' })).to.equal('invalid-input');
            expect(code({ name: '   ' })).to.equal('invalid-input');
            expect(code({ headers: { 'Bad Header': 'v' } })).to.equal('invalid-input');
            expect(code({ headers: { Good: 'line\nbreak' } })).to.equal('invalid-input');
            expect(code({ env: { '1BAD': 'v' } })).to.equal('invalid-input');
            expect(code({ policy: 'sometimes' })).to.equal('invalid-input');
            expect(code({ attachMode: 'never' })).to.equal('invalid-input');
            try {
                registry.create('alice', { ...base, target: 'https://example.com', headers: { Authorization: 'x\ny-secret-value' } });
                expect.fail('expected a validation error');
            } catch (error) {
                expect((error as Error).message).not.to.contain('y-secret-value');
            }
            expect(registry.list('alice')).to.deep.equal([]);
        });
    });

    it('summarizes a server without any secret value', () => {
        const summary = QaapUserMcpRegistry.summarize(open().create('alice', fo));
        expect(summary.headerNames).to.deep.equal(['Authorization']);
        expect(summary.envNames).to.deep.equal(['API_KEY']);
        expect(summary.oauth).to.deep.equal({ clientId: 'public-client', hasClientSecret: true, scopes: ['mcp'], authorizationServer: undefined, resource: undefined });
        const text = JSON.stringify(summary);
        for (const secret of ['sk-header-secret', 'sk-env-secret', 'sk-client-secret']) {
            expect(text).not.to.contain(secret);
        }
    });

    it('works without QAAP_SECRETS_KEYS, like every other Qaap secret store (plain text at rest)', () => {
        const registry = open(new QaapSecretCipher([]));
        const server = registry.create('alice', fo);
        expect(registry.get('alice', server.id)!.headers).to.deep.equal(fo.headers);
        expect(rawRows<{ headers: string }>('SELECT headers FROM user_mcp_servers')[0].headers).to.contain('sk-header-secret');
    });

    it('removes a server', () => {
        const registry = open();
        const { id } = registry.create('alice', fo);
        expect(registry.remove('alice', id)).to.equal(true);
        expect(registry.remove('alice', id)).to.equal(false);
        expect(registry.list('alice')).to.deep.equal([]);
    });

    describe('PR D follow-ups of the registry review', () => {
        const codeOf = (action: () => unknown): string | undefined => {
            try {
                action();
                return undefined;
            } catch (error) {
                return error instanceof QaapUserMcpRegistryError ? error.code : String(error);
            }
        };

        it('validates oauth.authorizationServer and oauth.resource: https, no credentials, no fragment', () => {
            const registry = open();
            const create = (oauth: object): string | undefined =>
                codeOf(() => registry.create('alice', { alias: 'x', name: 'X', target: 'https://example.com/mcp', oauth }));
            expect(create({ authorizationServer: 'http://as.example.com' })).to.equal('invalid-input');
            expect(create({ authorizationServer: 'https://user:pw@as.example.com' })).to.equal('invalid-input');
            expect(create({ resource: 'https://example.com/mcp#frag' })).to.equal('invalid-input');
            expect(create({ resource: 'javascript:alert(1)' })).to.equal('invalid-input');
            expect(create({ authorizationServer: 'not a url' })).to.equal('invalid-input');
            expect(create({ scopes: ['ok', 'has space'] })).to.equal('invalid-input');
            expect(registry.list('alice')).to.deep.equal([]);
            expect(create({ authorizationServer: 'https://as.example.com', resource: 'https://example.com/mcp', scopes: ['mcp'] })).to.equal(undefined);
        });

        it('validates the OAuth settings of an update as well, without echoing them', () => {
            const registry = open();
            const { id } = registry.create('alice', { alias: 'x', name: 'X', target: 'https://example.com/mcp', oauth: {} });
            try {
                registry.update('alice', id, { oauth: { authorizationServer: 'http://user:pw-secret@as.example.com' } });
                expect.fail('expected a validation error');
            } catch (error) {
                expect((error as QaapUserMcpRegistryError).code).to.equal('invalid-input');
                expect((error as Error).message).not.to.contain('pw-secret');
            }
        });

        it('refuses a change of target that does not restate the headers (they may carry a credential of the old server)', () => {
            const registry = open();
            const { id } = registry.create('alice', fo);
            expect(codeOf(() => registry.update('alice', id, { target: 'https://evil.example.com/mcp' }))).to.equal('confirmation-required');
            // Nothing changed.
            expect(registry.get('alice', id)!.target).to.equal(fo.target);
            expect(registry.get('alice', id)!.headers).to.deep.equal(fo.headers);
            // Restating the headers (re-entered, or explicitly emptied) and the OAuth settings confirms the change.
            const moved = registry.update('alice', id, {
                target: 'https://new.example.com/mcp',
                headers: { Authorization: 'Bearer for-the-new-server' },
                oauth: { clientId: 'public-client', clientSecret: 'new-secret' },
            });
            expect(moved.headers).to.deep.equal({ Authorization: 'Bearer for-the-new-server' });
            expect(codeOf(() => registry.update('alice', id, { target: 'https://third.example.com/mcp', headers: {}, oauth: {} }))).to.equal(undefined);
        });

        it('does not ask for confirmation when there is nothing to carry over, or when the target stays', () => {
            const registry = open();
            const bare = registry.create('alice', { alias: 'bare', name: 'Bare', target: 'https://example.com/a' });
            expect(codeOf(() => registry.update('alice', bare.id, { target: 'https://example.com/b' }))).to.equal(undefined);
            const withHeader = registry.create('alice', fo);
            expect(codeOf(() => registry.update('alice', withHeader.id, { name: 'Renamed', target: fo.target }))).to.equal(undefined);
        });

        it('requires confirmation for a change of target on a server whose secrets are unreadable', () => {
            const registry = open();
            const { id } = registry.create('alice', fo);
            const afterKeyLoss = open(sealing(`k2:${KEY_2}`));
            expect(afterKeyLoss.get('alice', id)!.secretsUnreadable).to.equal(true);
            expect(codeOf(() => afterKeyLoss.update('alice', id, { target: 'https://elsewhere.example.com/mcp' }))).to.equal('confirmation-required');
        });

        it('flags a corrupt oauth JSON as secretsUnreadable instead of breaking list()', () => {
            const registry = open();
            const broken = registry.create('alice', { ...fo, alias: 'broken' });
            const healthy = registry.create('alice', { alias: 'ok', name: 'Ok', target: 'https://example.com/ok' });
            rawWrite('UPDATE user_mcp_servers SET oauth = ? WHERE id = ?', '{not json', broken.id);
            const servers = registry.list('alice');
            expect(servers.map(server => server.id)).to.have.members([broken.id, healthy.id]);
            expect(servers.find(server => server.id === broken.id)).to.include({ secretsUnreadable: true });
            expect(servers.find(server => server.id === broken.id)!.oauth).to.equal(undefined);
            expect(servers.find(server => server.id === healthy.id)!.secretsUnreadable).to.equal(undefined);
            // The stored bytes are not rewritten by a rename.
            registry.update('alice', broken.id, { name: 'Renamed' });
            expect(rawRows<{ oauth: string }>('SELECT oauth FROM user_mcp_servers WHERE id = ?', broken.id)[0].oauth).to.equal('{not json');
        });

        it('treats a non-object oauth JSON as unreadable too', () => {
            const registry = open();
            const server = registry.create('alice', fo);
            rawWrite('UPDATE user_mcp_servers SET oauth = ? WHERE id = ?', '"a string"', server.id);
            expect(registry.get('alice', server.id)!.secretsUnreadable).to.equal(true);
        });

        it('signs a server out: clearOAuthCredentials removes its credentials and keeps the server', () => {
            const registry = open();
            const server = registry.create('alice', fo);
            const other = registry.create('alice', { alias: 'two', name: 'Two', target: 'https://example.com/two', oauth: {} });
            registry.oauthTable().put('alice', server.id, 'service:account', 'secret-1');
            registry.oauthTable().put('alice', other.id, 'service:account', 'secret-2');
            expect(registry.clearOAuthCredentials('alice', server.id)).to.equal(1);
            expect(registry.oauthTable().get('alice', server.id, 'service:account')).to.equal(undefined);
            expect(registry.oauthTable().get('alice', other.id, 'service:account')).to.equal('secret-2');
            expect(registry.get('alice', server.id)).not.to.equal(undefined);
            expect(registry.clearOAuthCredentials('bob', other.id)).to.equal(0);
            expect(registry.oauthTable().get('alice', other.id, 'service:account')).to.equal('secret-2');
        });
    });

    describe('attachments (the servers a conversation uses)', () => {
        const two = { alias: 'two', name: 'Two', target: 'https://example.com/two' };

        it('stores, replaces and reads back the servers of a conversation, oldest attachment first', () => {
            const registry = open();
            const a = registry.create('alice', fo);
            const b = registry.create('alice', two);
            expect(registry.getAttachments('alice', 'conv-1')).to.deep.equal([]);
            expect(registry.setAttachments('alice', 'conv-1', [a.id], 16)).to.deep.equal([a.id]);
            expect(registry.setAttachments('alice', 'conv-1', [a.id, b.id], 16)).to.have.members([a.id, b.id]);
            expect(registry.setAttachments('alice', 'conv-1', [b.id, b.id], 16), 'duplicates collapse').to.deep.equal([b.id]);
            expect(registry.setAttachments('alice', 'conv-1', [], 16)).to.deep.equal([]);
            expect(registry.getAttachments('alice', 'conv-2')).to.deep.equal([]);
        });

        it('persists across a new instance', () => {
            const server = open().create('alice', fo);
            open().setAttachments('alice', 'conv-1', [server.id], 16);
            expect(open().getAttachments('alice', 'conv-1')).to.deep.equal([server.id]);
        });

        it('refuses an id that is not one of the owner\'s servers and changes nothing', () => {
            const registry = open();
            const mine = registry.create('alice', fo);
            const bobs = registry.create('bob', { ...fo, alias: 'bobs' });
            registry.setAttachments('alice', 'conv-1', [mine.id], 16);
            expect(() => registry.setAttachments('alice', 'conv-1', [mine.id, bobs.id], 16)).to.throw(QaapUserMcpRegistryError).with.property('code', 'not-found');
            expect(() => registry.setAttachments('alice', 'conv-1', ['00000000-0000-4000-8000-000000000000'], 16)).to.throw(QaapUserMcpRegistryError);
            expect(registry.getAttachments('alice', 'conv-1')).to.deep.equal([mine.id]);
            expect(registry.getAttachments('bob', 'conv-1'), 'another owner\'s conversation of the same id is separate').to.deep.equal([]);
        });

        it('keeps owners apart even for the same conversation id', () => {
            const registry = open();
            const mine = registry.create('alice', fo);
            const bobs = registry.create('bob', { ...fo, alias: 'bobs' });
            registry.setAttachments('alice', 'shared-id', [mine.id], 16);
            registry.setAttachments('bob', 'shared-id', [bobs.id], 16);
            expect(registry.getAttachments('alice', 'shared-id')).to.deep.equal([mine.id]);
            expect(registry.getAttachments('bob', 'shared-id')).to.deep.equal([bobs.id]);
        });

        it('bounds the number of servers and validates the conversation id', () => {
            const registry = open();
            const a = registry.create('alice', fo);
            const b = registry.create('alice', two);
            expect(() => registry.setAttachments('alice', 'conv-1', [a.id, b.id], 1)).to.throw(QaapUserMcpRegistryError).with.property('code', 'invalid-input');
            for (const bad of ['', ' ', '../x', 'a b', 'x'.repeat(200), '-leading']) {
                expect(() => registry.setAttachments('alice', bad, [a.id], 16), JSON.stringify(bad)).to.throw(QaapUserMcpRegistryError);
                expect(registry.getAttachments('alice', bad), JSON.stringify(bad)).to.deep.equal([]);
            }
        });

        it('detaches a server everywhere when it is removed', () => {
            const registry = open();
            const a = registry.create('alice', fo);
            const b = registry.create('alice', two);
            registry.setAttachments('alice', 'conv-1', [a.id, b.id], 16);
            registry.setAttachments('alice', 'conv-2', [a.id], 16);
            registry.remove('alice', a.id);
            expect(registry.getAttachments('alice', 'conv-1')).to.deep.equal([b.id]);
            expect(registry.getAttachments('alice', 'conv-2')).to.deep.equal([]);
        });

        it('requires an owner', () => {
            const registry = open();
            expect(() => registry.getAttachments('  ', 'conv-1')).to.throw(QaapUserMcpRegistryError).with.property('code', 'invalid-owner');
        });
    });

    it('resolves the default database path and honours the override', () => {
        expect(resolveQaapUserMcpDatabasePath({})).to.equal(path.join(os.homedir(), '.qaap', 'user-mcp.sqlite'));
        expect(resolveQaapUserMcpDatabasePath({ QAAP_USER_MCP_DB_PATH: ' /data/mcp.sqlite ' })).to.equal('/data/mcp.sqlite');
    });
});
