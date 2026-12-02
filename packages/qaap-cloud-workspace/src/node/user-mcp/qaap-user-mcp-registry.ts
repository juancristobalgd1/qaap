// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnection, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_USER_MCP_ALIAS_PATTERN,
    QaapUserMcpAttachMode,
    QaapUserMcpOAuthConfig,
    QaapUserMcpPolicy,
    QaapUserMcpServer,
    QaapUserMcpServerInput,
    QaapUserMcpServerPatch,
    QaapUserMcpServerSummary,
    QaapUserMcpTransport,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';

/** Environment variable that moves the registry database (tests, operators). */
export const QAAP_USER_MCP_DB_PATH_ENV = 'QAAP_USER_MCP_DB_PATH';

const MAX_NAME_LENGTH = 100;
const MAX_TARGET_LENGTH = 2048;
const MAX_ENTRIES = 64;
/** Servers one owner may register. */
const MAX_SERVERS_PER_OWNER = 50;
/** Headers that belong to the HTTP transport itself: a user value would break the connection or smuggle a request. */
const RESERVED_HEADER_NAMES = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection', 'keep-alive']);
const MAX_VALUE_LENGTH = 8192;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * The registry has its own SQLite file instead of a shared migration: adding a step to
 * `QAAP_SQLITE_SCHEMA_MIGRATIONS` would raise `user_version` of every Qaap store, and a rollback to an
 * older build would then refuse to open all of them. These tables are created idempotently on the
 * shared connection and an older build simply never opens this file.
 */
const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS user_mcp_servers (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        alias TEXT NOT NULL,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        target TEXT NOT NULL,
        headers TEXT NOT NULL,
        env TEXT NOT NULL,
        oauth TEXT,
        policy TEXT NOT NULL,
        attach_mode TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, alias)
    );
    CREATE TABLE IF NOT EXISTS user_mcp_oauth (
        owner TEXT NOT NULL,
        server_id TEXT NOT NULL,
        store_key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, server_id, store_key),
        FOREIGN KEY (owner, server_id) REFERENCES user_mcp_servers (owner, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS user_mcp_attachments (
        owner TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, conversation_id, server_id),
        FOREIGN KEY (owner, server_id) REFERENCES user_mcp_servers (owner, id) ON DELETE CASCADE
    );
`;

const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type QaapUserMcpRegistryErrorCode =
    | 'invalid-owner'
    | 'invalid-alias'
    | 'alias-taken'
    | 'invalid-input'
    | 'confirmation-required'
    /** The URL is well-formed but the gateway refuses to call it (not https, not a public host name). */
    | 'url-not-allowed'
    | 'not-found';

/** Stable, secret-free error of the registry: callers branch on `code`, never on the message. */
export class QaapUserMcpRegistryError extends Error {
    constructor(readonly code: QaapUserMcpRegistryErrorCode, message: string) {
        super(message);
        this.name = 'QaapUserMcpRegistryError';
    }
}

export interface QaapUserMcpRegistryOptions {
    readonly databasePath?: string;
    readonly cipher?: QaapSecretCipher;
    readonly connections?: QaapSqliteConnectionRegistry;
}

interface ServerRow {
    owner: string;
    id: string;
    alias: string;
    name: string;
    transport: string;
    target: string;
    headers: string;
    env: string;
    oauth: string | null;
    policy: string;
    attach_mode: string;
    enabled: number;
    created_at: number;
    updated_at: number;
}

/** `~/.qaap/user-mcp.sqlite`, unless `QAAP_USER_MCP_DB_PATH` points elsewhere. */
export function resolveQaapUserMcpDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
    return env[QAAP_USER_MCP_DB_PATH_ENV]?.trim() || path.join(os.homedir(), '.qaap', 'user-mcp.sqlite');
}

/**
 * Per-user registry of MCP servers. Headers, env values and the OAuth client secret are sealed with
 * `QaapSecretCipher`, bound (AAD) to `mcp:<login>:<serverId>:<field>`, so a value copied to another
 * user, server or field no longer opens. Without `QAAP_SECRETS_KEYS` the cipher passes values through,
 * like every other Qaap secret store.
 */
export class QaapUserMcpRegistry {

    protected readonly databasePath: string;
    protected readonly cipher: QaapSecretCipher;
    protected readonly connections: QaapSqliteConnectionRegistry;
    protected readonly preparedConnections = new WeakSet<QaapSqliteConnection>();

    constructor(options: QaapUserMcpRegistryOptions = {}) {
        this.databasePath = options.databasePath ?? resolveQaapUserMcpDatabasePath();
        this.cipher = options.cipher ?? QaapSecretCipher.fromEnvironment();
        this.connections = options.connections ?? QaapSqliteConnectionRegistry.shared;
        // Open eagerly so an unwritable directory fails at startup, not on the first request.
        this.connection();
    }

    list(ownerLogin: string): QaapUserMcpServer[] {
        const owner = this.owner(ownerLogin);
        const rows = this.connection().prepare(
            'SELECT * FROM user_mcp_servers WHERE owner = ? ORDER BY created_at, id',
        ).all(owner) as unknown as ServerRow[];
        return rows.map(row => this.fromRow(row));
    }

    get(ownerLogin: string, id: string): QaapUserMcpServer | undefined {
        const owner = this.owner(ownerLogin);
        const row = this.connection().prepare(
            'SELECT * FROM user_mcp_servers WHERE owner = ? AND id = ?',
        ).get(owner, id) as unknown as ServerRow | undefined;
        return row ? this.fromRow(row) : undefined;
    }

    getByAlias(ownerLogin: string, alias: string): QaapUserMcpServer | undefined {
        const owner = this.owner(ownerLogin);
        const row = this.connection().prepare(
            'SELECT * FROM user_mcp_servers WHERE owner = ? AND alias = ?',
        ).get(owner, alias) as unknown as ServerRow | undefined;
        return row ? this.fromRow(row) : undefined;
    }

    create(ownerLogin: string, input: QaapUserMcpServerInput): QaapUserMcpServer {
        const owner = this.owner(ownerLogin);
        const transport = input.transport ?? 'http';
        this.assertAlias(input.alias);
        this.assertName(input.name);
        this.assertTarget(transport, input.target);
        this.assertOAuth(input.oauth);
        const headers = this.checkedEntries(input.headers, HEADER_NAME_PATTERN, 'header');
        const env = this.checkedEntries(input.env, ENV_NAME_PATTERN, 'environment variable');
        const policy = this.checkedPolicy(input.policy ?? 'ask');
        const attachMode = this.checkedAttachMode(input.attachMode ?? 'conversation');
        const now = Date.now();
        const id = randomUUID();
        return this.transaction(connection => {
            this.assertAliasFree(connection, owner, input.alias, undefined);
            const count = connection.prepare('SELECT COUNT(*) AS total FROM user_mcp_servers WHERE owner = ?').get(owner) as { total?: number | bigint } | undefined;
            if (Number(count?.total ?? 0) >= MAX_SERVERS_PER_OWNER) {
                throw new QaapUserMcpRegistryError('invalid-input', `At most ${MAX_SERVERS_PER_OWNER} MCP servers per user`);
            }
            connection.prepare(`
                INSERT INTO user_mcp_servers
                    (owner, id, alias, name, transport, target, headers, env, oauth, policy, attach_mode, enabled, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                owner, id, input.alias, input.name.trim(), transport, input.target.trim(),
                this.seal(owner, id, 'headers', JSON.stringify(headers)),
                this.seal(owner, id, 'env', JSON.stringify(env)),
                this.sealOAuth(owner, id, input.oauth) ?? null,
                policy, attachMode, input.enabled === false ? 0 : 1, now, now,
            );
            return this.requireServer(connection, owner, id);
        });
    }

    /**
     * Changes the given fields. Moving a server to another target also drops its stored OAuth tokens: a
     * token issued for one resource must never be presented to another. The same holds for the sealed
     * `headers` (they may carry an `Authorization` for the old server) and for an OAuth client secret
     * (registered with the old authorization server): a change of target that does not restate them is
     * refused with `confirmation-required`, so they are confirmed (or replaced, or emptied) explicitly
     * instead of silently following the server to its new address.
     */
    update(ownerLogin: string, id: string, patch: QaapUserMcpServerPatch): QaapUserMcpServer {
        const owner = this.owner(ownerLogin);
        return this.transaction(connection => {
            const current = this.requireServer(connection, owner, id);
            const alias = patch.alias ?? current.alias;
            const name = patch.name ?? current.name;
            const target = patch.target ?? current.target;
            if (patch.alias !== undefined) {
                this.assertAlias(alias);
                this.assertAliasFree(connection, owner, alias, id);
            }
            if (patch.name !== undefined) {
                this.assertName(name);
            }
            if (patch.target !== undefined) {
                this.assertTarget(current.transport, target);
            }
            this.assertOAuth(patch.oauth);
            const targetChanged = patch.target !== undefined && target.trim() !== current.target;
            if (targetChanged) {
                this.assertCredentialsRestated(current, patch);
            }
            const policy = patch.policy === undefined ? current.policy : this.checkedPolicy(patch.policy);
            const attachMode = patch.attachMode === undefined ? current.attachMode : this.checkedAttachMode(patch.attachMode);
            // Sealed columns that are not being replaced keep their stored bytes: re-sealing the empty
            // placeholders of an unreadable server would destroy what is still on disk.
            const stored = this.requireRow(connection, owner, id);
            const headers = patch.headers === undefined
                ? stored.headers
                : this.seal(owner, id, 'headers', JSON.stringify(this.checkedEntries(patch.headers, HEADER_NAME_PATTERN, 'header')));
            const env = patch.env === undefined
                ? stored.env
                : this.seal(owner, id, 'env', JSON.stringify(this.checkedEntries(patch.env, ENV_NAME_PATTERN, 'environment variable')));
            const oauth = patch.oauth === undefined ? stored.oauth : this.sealOAuth(owner, id, patch.oauth) ?? null;
            connection.prepare(`
                UPDATE user_mcp_servers
                SET alias = ?, name = ?, target = ?, headers = ?, env = ?, oauth = ?, policy = ?, attach_mode = ?, enabled = ?, updated_at = ?
                WHERE owner = ? AND id = ?
            `).run(
                alias, name.trim(), target.trim(), headers, env, oauth,
                policy, attachMode, (patch.enabled ?? current.enabled) ? 1 : 0, Date.now(),
                owner, id,
            );
            const oauthIdentityChanged = patch.oauth !== undefined
                && QaapUserMcpRegistry.oauthIdentity(patch.oauth) !== QaapUserMcpRegistry.oauthIdentity(current.oauth);
            if (target.trim() !== current.target || oauthIdentityChanged) {
                connection.prepare('DELETE FROM user_mcp_oauth WHERE owner = ? AND server_id = ?').run(owner, id);
            }
            return this.requireServer(connection, owner, id);
        });
    }

    /**
     * A free alias for a server called `seed`: its letters and digits, lower-cased, cut to 8 characters, with a
     * number added when another server already uses it. Never throws for an unusable seed (`mcp` is the fallback).
     */
    suggestAlias(ownerLogin: string, seed: string): string {
        const owner = this.owner(ownerLogin);
        const base = (typeof seed === 'string' ? seed : '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'mcp';
        const taken = (alias: string): boolean => !!this.connection().prepare(
            'SELECT 1 AS present FROM user_mcp_servers WHERE owner = ? AND alias = ?',
        ).get(owner, alias);
        if (!taken(base)) {
            return base;
        }
        for (let n = 2; n < 1000; n++) {
            const suffix = String(n);
            const candidate = `${base.slice(0, 8 - suffix.length)}${suffix}`;
            if (!taken(candidate)) {
                return candidate;
            }
        }
        throw new QaapUserMcpRegistryError('alias-taken', 'No free alias is left for this server name');
    }

    /** Deletes every stored OAuth credential of the server (sign out); the server itself stays. Returns how many were removed. */
    clearOAuthCredentials(ownerLogin: string, id: string): number {
        const owner = this.owner(ownerLogin);
        return this.transaction(connection =>
            Number(connection.prepare('DELETE FROM user_mcp_oauth WHERE owner = ? AND server_id = ?').run(owner, id).changes));
    }

    /** Removes the server and, through the foreign key, its OAuth credentials. */
    remove(ownerLogin: string, id: string): boolean {
        const owner = this.owner(ownerLogin);
        return this.transaction(connection =>
            Number(connection.prepare('DELETE FROM user_mcp_servers WHERE owner = ? AND id = ?').run(owner, id).changes) > 0);
    }

    /** Ids of the servers attached to a conversation (the composer toggle), oldest attachment first. Unknown conversations have none. */
    getAttachments(ownerLogin: string, conversationId: string): string[] {
        const owner = this.owner(ownerLogin);
        if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
            return [];
        }
        const rows = this.connection().prepare(
            'SELECT server_id FROM user_mcp_attachments WHERE owner = ? AND conversation_id = ? ORDER BY created_at, server_id',
        ).all(owner, conversationId) as Array<{ server_id: string }>;
        return rows.map(row => row.server_id);
    }

    /**
     * Replaces the servers attached to a conversation. Every id must be one of the owner's servers (else
     * `not-found`, nothing changes) and at most `maxServers` may be attached. Removing a server detaches it everywhere.
     */
    setAttachments(ownerLogin: string, conversationId: string, serverIds: readonly string[], maxServers: number): string[] {
        const owner = this.owner(ownerLogin);
        if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The conversation id is not valid');
        }
        const unique = [...new Set(serverIds)];
        if (unique.length > maxServers || unique.some(id => typeof id !== 'string')) {
            throw new QaapUserMcpRegistryError('invalid-input', `At most ${maxServers} servers can be attached`);
        }
        return this.transaction(connection => {
            for (const id of unique) {
                this.requireRow(connection, owner, id);
            }
            const stored = this.getAttachments(owner, conversationId);
            const now = Date.now();
            for (const id of stored.filter(existing => !unique.includes(existing))) {
                connection.prepare('DELETE FROM user_mcp_attachments WHERE owner = ? AND conversation_id = ? AND server_id = ?').run(owner, conversationId, id);
            }
            for (const id of unique.filter(added => !stored.includes(added))) {
                connection.prepare(
                    'INSERT INTO user_mcp_attachments (owner, conversation_id, server_id, created_at) VALUES (?, ?, ?, ?)',
                ).run(owner, conversationId, id, now);
            }
            return this.getAttachments(owner, conversationId);
        });
    }

    /** Table access for {@link QaapUserMcpKeyStore}, the `KeyStoreService` of the upstream MCP OAuth provider. */
    oauthTable(): QaapUserMcpOAuthTable {
        return new QaapUserMcpOAuthTable(this.cipher, () => this.connection(), operation => this.transaction(operation));
    }

    /** Browser-safe projection: the values of headers, env and the client secret never leave the backend. */
    static summarize(server: QaapUserMcpServer): QaapUserMcpServerSummary {
        return {
            id: server.id,
            alias: server.alias,
            name: server.name,
            transport: server.transport,
            target: server.target,
            headerNames: Object.keys(server.headers),
            envNames: Object.keys(server.env),
            oauth: server.oauth && {
                clientId: server.oauth.clientId,
                hasClientSecret: !!server.oauth.clientSecret,
                scopes: server.oauth.scopes,
                authorizationServer: server.oauth.authorizationServer,
                resource: server.oauth.resource,
            },
            policy: server.policy,
            attachMode: server.attachMode,
            enabled: server.enabled,
            secretsUnreadable: server.secretsUnreadable,
            createdAt: server.createdAt,
            updatedAt: server.updatedAt,
        };
    }

    /**
     * What the stored OAuth tokens were issued for: client, authorization server, resource and scopes.
     * When any of these changes the tokens belong to another grant and must not be reused. The client
     * secret is not part of it: rotating the secret of the same client keeps its grants valid.
     */
    protected static oauthIdentity(oauth: QaapUserMcpOAuthConfig | undefined): string {
        if (!oauth) {
            return '';
        }
        return JSON.stringify([
            oauth.clientId?.trim() ?? '',
            oauth.authorizationServer?.trim() ?? '',
            oauth.resource?.trim() ?? '',
            [...(oauth.scopes ?? [])].map(scope => scope.trim()).sort(),
        ]);
    }

    /** Canonical owner key (trimmed, lower-case). Throws `invalid-owner` for an empty login. */
    static normalizeOwner(login: string): string {
        const owner = typeof login === 'string' ? login.trim().toLowerCase() : '';
        if (!owner) {
            throw new QaapUserMcpRegistryError('invalid-owner', 'A user MCP registry entry needs an authenticated owner');
        }
        return owner;
    }

    /** AAD of a sealed registry field. The login is URI-encoded so no value can forge another login's context. */
    static aad(ownerLogin: string, serverId: string, field: string): string {
        return `mcp:${encodeURIComponent(ownerLogin)}:${serverId}:${field}`;
    }

    protected connection(): QaapSqliteConnection {
        const connection = this.connections.acquire(this.databasePath);
        if (!this.preparedConnections.has(connection)) {
            connection.database.exec(SCHEMA_SQL);
            this.preparedConnections.add(connection);
        }
        return connection;
    }

    protected transaction<T>(operation: (connection: QaapSqliteConnection) => T): T {
        const connection = this.connection();
        if (connection.transactionDepth > 0) {
            return operation(connection);
        }
        connection.database.exec('BEGIN IMMEDIATE');
        connection.transactionDepth = 1;
        try {
            const result = operation(connection);
            connection.database.exec('COMMIT');
            connection.afterWrite();
            return result;
        } catch (error) {
            try {
                connection.database.exec('ROLLBACK');
            } catch {
                // Keep the original error.
            }
            throw error;
        } finally {
            connection.transactionDepth = 0;
        }
    }

    protected owner(login: string): string {
        return QaapUserMcpRegistry.normalizeOwner(login);
    }

    protected seal(owner: string, id: string, field: string, plain: string): string {
        return this.cipher.encrypt(plain, QaapUserMcpRegistry.aad(owner, id, field));
    }

    protected sealOAuth(owner: string, id: string, oauth: QaapUserMcpOAuthConfig | undefined): string | undefined {
        if (!oauth) {
            return undefined;
        }
        const stored = { ...oauth, clientSecret: oauth.clientSecret ? this.seal(owner, id, 'clientSecret', oauth.clientSecret) : undefined };
        return JSON.stringify(stored);
    }

    protected requireServer(connection: QaapSqliteConnection, owner: string, id: string): QaapUserMcpServer {
        return this.fromRow(this.requireRow(connection, owner, id));
    }

    protected requireRow(connection: QaapSqliteConnection, owner: string, id: string): ServerRow {
        const row = connection.prepare(
            'SELECT * FROM user_mcp_servers WHERE owner = ? AND id = ?',
        ).get(owner, id) as unknown as ServerRow | undefined;
        if (!row) {
            throw new QaapUserMcpRegistryError('not-found', 'User MCP server not found');
        }
        return row;
    }

    protected fromRow(row: ServerRow): QaapUserMcpServer {
        let unreadable = false;
        const open = <T>(field: string, stored: string, fallback: T, parse: (plain: string) => T): T => {
            try {
                return parse(this.cipher.decrypt(stored, QaapUserMcpRegistry.aad(row.owner, row.id, field)));
            } catch {
                unreadable = true;
                return fallback;
            }
        };
        const headers = open<Record<string, string>>('headers', row.headers, {}, plain => JSON.parse(plain));
        const env = open<Record<string, string>>('env', row.env, {}, plain => JSON.parse(plain));
        let oauth: QaapUserMcpOAuthConfig | undefined;
        if (row.oauth) {
            let stored: QaapUserMcpOAuthConfig | undefined;
            try {
                const parsed: unknown = JSON.parse(row.oauth);
                stored = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as QaapUserMcpOAuthConfig : undefined;
            } catch {
                stored = undefined;
            }
            if (stored) {
                const clientSecret = stored.clientSecret
                    ? open<string | undefined>('clientSecret', stored.clientSecret, undefined, plain => plain)
                    : undefined;
                oauth = { ...stored, clientSecret };
            } else {
                // A corrupt OAuth blob must not break `list()` for the whole owner: the server is flagged as
                // needing attention, and without OAuth settings the gateway never starts it. The stored bytes
                // are left untouched.
                unreadable = true;
            }
        }
        return {
            id: row.id,
            alias: row.alias,
            name: row.name,
            transport: row.transport as QaapUserMcpTransport,
            target: row.target,
            headers,
            env,
            oauth,
            policy: row.policy as QaapUserMcpPolicy,
            attachMode: row.attach_mode as QaapUserMcpAttachMode,
            enabled: row.enabled === 1,
            ...(unreadable ? { secretsUnreadable: true } : {}),
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
        };
    }

    protected assertAlias(alias: string): void {
        if (typeof alias !== 'string' || !QAAP_USER_MCP_ALIAS_PATTERN.test(alias)) {
            throw new QaapUserMcpRegistryError('invalid-alias', 'The alias must be 1–8 lower-case letters or digits');
        }
    }

    protected assertAliasFree(connection: QaapSqliteConnection, owner: string, alias: string, exceptId: string | undefined): void {
        const taken = connection.prepare(
            'SELECT id FROM user_mcp_servers WHERE owner = ? AND alias = ?',
        ).get(owner, alias) as { id?: string } | undefined;
        if (taken && taken.id !== exceptId) {
            throw new QaapUserMcpRegistryError('alias-taken', 'Another MCP server already uses this alias');
        }
    }

    protected assertName(name: string): void {
        if (typeof name !== 'string' || !name.trim() || name.trim().length > MAX_NAME_LENGTH) {
            throw new QaapUserMcpRegistryError('invalid-input', `The name must be 1–${MAX_NAME_LENGTH} characters`);
        }
    }

    protected assertTarget(transport: QaapUserMcpTransport, target: string): void {
        if (transport !== 'http' && transport !== 'stdio') {
            throw new QaapUserMcpRegistryError('invalid-input', 'Unknown MCP transport');
        }
        const trimmed = typeof target === 'string' ? target.trim() : '';
        if (!trimmed || trimmed.length > MAX_TARGET_LENGTH) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The target is empty or too long');
        }
        if (transport === 'stdio') {
            return;
        }
        let url: URL;
        try {
            url = new URL(trimmed);
        } catch {
            throw new QaapUserMcpRegistryError('invalid-input', 'The server URL is not valid');
        }
        if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The server URL must be http(s) without embedded credentials');
        }
    }

    /**
     * `authorizationServer` and `resource` are fetched and presented to the browser later, so they are
     * validated here, before they are stored: `https` only, no embedded credentials, no fragment. The
     * gateway checks them again before use (rows written by an older build, or edited on disk) and the
     * egress proxy decides which hosts are reachable at all.
     */
    protected assertOAuth(oauth: QaapUserMcpOAuthConfig | undefined): void {
        if (oauth === undefined) {
            return;
        }
        if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The OAuth settings are not valid');
        }
        for (const [label, value] of [['authorization server', oauth.authorizationServer], ['resource', oauth.resource]] as const) {
            if (value === undefined || value === '') {
                continue;
            }
            const problem = QaapUserMcpRegistry.oauthUrlProblem(value);
            if (problem) {
                throw new QaapUserMcpRegistryError('invalid-input', `The OAuth ${label} ${problem}`);
            }
        }
        if (oauth.clientId !== undefined && (typeof oauth.clientId !== 'string' || oauth.clientId.length > 256 || /[\s\0]/.test(oauth.clientId))) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The OAuth client id is not valid');
        }
        if (oauth.clientSecret !== undefined && (typeof oauth.clientSecret !== 'string' || oauth.clientSecret.length > MAX_VALUE_LENGTH || /[\r\n\0]/.test(oauth.clientSecret))) {
            throw new QaapUserMcpRegistryError('invalid-input', 'The OAuth client secret is not valid');
        }
        if (oauth.scopes !== undefined) {
            const scopes = oauth.scopes;
            if (!Array.isArray(scopes) || scopes.length > 32 || scopes.some(scope => typeof scope !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/.test(scope))) {
                throw new QaapUserMcpRegistryError('invalid-input', 'The OAuth scopes are not valid');
            }
        }
    }

    /** Why `value` cannot be an OAuth `authorizationServer` / `resource`, or `undefined` when it can. */
    static oauthUrlProblem(value: unknown): string | undefined {
        if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_TARGET_LENGTH) {
            return 'URL is empty or too long';
        }
        let url: URL;
        try {
            url = new URL(value.trim());
        } catch {
            return 'URL is not valid';
        }
        if (url.protocol !== 'https:') {
            return 'URL must use https';
        }
        if (url.username || url.password) {
            return 'URL must not contain credentials';
        }
        if (url.hash) {
            return 'URL must not contain a fragment';
        }
        return undefined;
    }

    /** See {@link update}: what a change of target must restate because it could follow the server to a new address. */
    protected assertCredentialsRestated(current: QaapUserMcpServer, patch: QaapUserMcpServerPatch): void {
        const needs: string[] = [];
        if (patch.headers === undefined && (Object.keys(current.headers).length > 0 || current.secretsUnreadable)) {
            needs.push('headers');
        }
        if (patch.oauth === undefined && (current.oauth?.clientSecret || current.secretsUnreadable)) {
            needs.push('OAuth settings');
        }
        if (needs.length > 0) {
            throw new QaapUserMcpRegistryError('confirmation-required',
                `Changing the server URL requires restating its ${needs.join(' and ')} (they could carry credentials of the old server)`);
        }
    }

    protected checkedEntries(entries: Readonly<Record<string, string>> | undefined, namePattern: RegExp, label: string): Record<string, string> {
        const result: Record<string, string> = {};
        const names = Object.keys(entries ?? {});
        if (names.length > MAX_ENTRIES) {
            throw new QaapUserMcpRegistryError('invalid-input', `Too many ${label} entries (maximum ${MAX_ENTRIES})`);
        }
        for (const name of names) {
            const value = entries![name];
            if (!namePattern.test(name) || (namePattern === HEADER_NAME_PATTERN && RESERVED_HEADER_NAMES.has(name.toLowerCase())) || typeof value !== 'string' || value.length > MAX_VALUE_LENGTH || /[\r\n\0]/.test(value)) {
                throw new QaapUserMcpRegistryError('invalid-input', `Invalid ${label} "${name.slice(0, 40)}"`);
            }
            result[name] = value;
        }
        return result;
    }

    protected checkedPolicy(policy: QaapUserMcpPolicy): QaapUserMcpPolicy {
        if (policy !== 'ask' && policy !== 'allow') {
            throw new QaapUserMcpRegistryError('invalid-input', 'Unknown tool policy');
        }
        return policy;
    }

    protected checkedAttachMode(mode: QaapUserMcpAttachMode): QaapUserMcpAttachMode {
        if (mode !== 'conversation' && mode !== 'always') {
            throw new QaapUserMcpRegistryError('invalid-input', 'Unknown attach mode');
        }
        return mode;
    }
}

/**
 * Raw access to `user_mcp_oauth` for {@link QaapUserMcpKeyStore}. Kept separate so the key store does not
 * reach into the registry's connection handling.
 */
export class QaapUserMcpOAuthTable {

    constructor(
        protected readonly cipher: QaapSecretCipher,
        protected readonly connection: () => QaapSqliteConnection,
        protected readonly transaction: <T>(operation: (connection: QaapSqliteConnection) => T) => T,
    ) { }

    put(owner: string, serverId: string, storeKey: string, plain: string): void {
        const sealed = this.cipher.encrypt(plain, QaapUserMcpRegistry.aad(owner, serverId, storeKey));
        this.transaction(connection => {
            const exists = connection.prepare('SELECT 1 AS present FROM user_mcp_servers WHERE owner = ? AND id = ?').get(owner, serverId);
            if (!exists) {
                throw new QaapUserMcpRegistryError('not-found', 'User MCP server not found');
            }
            connection.prepare(`
                INSERT INTO user_mcp_oauth (owner, server_id, store_key, value, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (owner, server_id, store_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(owner, serverId, storeKey, sealed, Date.now());
        });
    }

    /** `undefined` when absent or when the stored value no longer opens (it is then treated as signed out). */
    get(owner: string, serverId: string, storeKey: string): string | undefined {
        const row = this.connection().prepare(
            'SELECT value FROM user_mcp_oauth WHERE owner = ? AND server_id = ? AND store_key = ?',
        ).get(owner, serverId, storeKey) as { value?: string } | undefined;
        return row?.value === undefined ? undefined : this.open(owner, serverId, storeKey, row.value);
    }

    delete(owner: string, serverId: string, storeKey: string): boolean {
        return this.transaction(connection => Number(connection.prepare(
            'DELETE FROM user_mcp_oauth WHERE owner = ? AND server_id = ? AND store_key = ?',
        ).run(owner, serverId, storeKey).changes) > 0);
    }

    /** Every `(serverId, storeKey)` of the owner, without opening any value. */
    keys(owner: string): Array<{ serverId: string; storeKey: string }> {
        const rows = this.connection().prepare(
            'SELECT server_id, store_key FROM user_mcp_oauth WHERE owner = ? ORDER BY server_id, store_key',
        ).all(owner) as Array<{ server_id: string; store_key: string }>;
        return rows.map(row => ({ serverId: row.server_id, storeKey: row.store_key }));
    }

    protected open(owner: string, serverId: string, storeKey: string, stored: string): string | undefined {
        try {
            return this.cipher.decrypt(stored, QaapUserMcpRegistry.aad(owner, serverId, storeKey));
        } catch {
            console.warn('[qaap-user-mcp] a stored OAuth credential could not be opened; treating the server as signed out');
            return undefined;
        }
    }
}
