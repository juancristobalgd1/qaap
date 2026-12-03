// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnection, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_REMOTE_SSH_DEFAULT_PORT,
    QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY,
    QAAP_REMOTE_SSH_MAX_HOSTS,
    QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY,
    QAAP_REMOTE_SSH_MAX_LABEL_LENGTH,
    QAAP_REMOTE_SSH_MAX_USERNAME_LENGTH,
    QAAP_REMOTE_SSH_USERNAME_PATTERN,
    QaapRemoteSshErrorCode,
    QaapRemoteSshHostInput,
    QaapRemoteSshHostKeyPin,
    QaapRemoteSshHostKeyState,
    QaapRemoteSshHostList,
    QaapRemoteSshHostSummary,
    QaapRemoteSshKeyInput,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyError, QaapRemoteSshKeyPair, QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';

/** Environment variable that moves the registry database (tests, operators). */
export const QAAP_REMOTE_SSH_DB_PATH_ENV = 'QAAP_REMOTE_SSH_DB_PATH';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Creation records are only needed for the rolling day; the rest is pruned on the next creation. */
const CREATION_RETENTION_MS = 2 * DAY_MS;

/**
 * The registry has its own SQLite file, like the user MCP registry: adding a step to `QAAP_SQLITE_SCHEMA_MIGRATIONS`
 * would raise `user_version` of every Qaap store, and a rollback to an older build would then refuse to open all of
 * them. The tables are created idempotently on the shared connection and an older build never opens this file.
 */
const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS remote_ssh_hosts (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        host_key_algorithm TEXT,
        host_key_fingerprint TEXT,
        host_key_confirmed_at INTEGER,
        private_key TEXT NOT NULL,
        public_key_type TEXT NOT NULL,
        public_key TEXT NOT NULL,
        key_fingerprint TEXT NOT NULL,
        key_imported INTEGER NOT NULL,
        key_created_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, host, port, username)
    );
    CREATE TABLE IF NOT EXISTS remote_ssh_creations (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
    );
    CREATE INDEX IF NOT EXISTS remote_ssh_creations_by_owner ON remote_ssh_creations (owner, created_at);
    CREATE TABLE IF NOT EXISTS remote_ssh_key_regenerations (
        owner TEXT NOT NULL,
        host_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS remote_ssh_key_regenerations_by_host ON remote_ssh_key_regenerations (owner, host_id, created_at);
`;

/** Stable, secret-free error of the registry: callers branch on `code`, never on the message. */
export class QaapRemoteSshRegistryError extends Error {
    constructor(readonly code: QaapRemoteSshErrorCode, message: string) {
        super(message);
        this.name = 'QaapRemoteSshRegistryError';
    }
}

export interface QaapRemoteSshRegistryOptions {
    readonly validator: QaapRemoteSshHostValidator;
    readonly keys: QaapRemoteSshKeyService;
    readonly policy: QaapRemoteHostKeyPolicy;
    readonly databasePath?: string;
    readonly cipher?: QaapSecretCipher;
    readonly connections?: QaapSqliteConnectionRegistry;
    /** Clock, replaced by tests. */
    readonly now?: () => number;
    readonly env?: NodeJS.ProcessEnv;
}

/** A registered server without any key material but the public half. What the backend passes around. */
export interface QaapRemoteSshHostRecord {
    readonly id: string;
    /** Normalized login of the owner. */
    readonly owner: string;
    readonly label: string;
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly hostKey?: QaapRemoteSshHostKeyState;
    readonly publicKeyType: string;
    readonly publicKeyBase64: string;
    readonly keyFingerprint: string;
    readonly importedKey: boolean;
    readonly keyCreatedAt: number;
    readonly createdAt: number;
    readonly updatedAt: number;
}

interface HostRow {
    owner: string;
    id: string;
    label: string;
    host: string;
    port: number;
    username: string;
    host_key_algorithm: string | null;
    host_key_fingerprint: string | null;
    host_key_confirmed_at: number | null;
    private_key: string;
    public_key_type: string;
    public_key: string;
    key_fingerprint: string;
    key_imported: number;
    key_created_at: number;
    created_at: number;
    updated_at: number;
}

/** `~/.qaap/remote-ssh.sqlite`, unless `QAAP_REMOTE_SSH_DB_PATH` points elsewhere. */
export function resolveQaapRemoteSshDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
    return env[QAAP_REMOTE_SSH_DB_PATH_ENV]?.trim() || path.join(os.homedir(), '.qaap', 'remote-ssh.sqlite');
}

/**
 * Per-user registry of remote SSH servers: where to connect, the key Qaaq connects with, and the host key the user
 * confirmed.
 *
 * The private key is sealed with `QaapSecretCipher` and bound (AAD) to `ssh:<login>:<hostId>:privateKey`, so a value
 * copied to another user or server no longer opens. It is opened only by {@link openPrivateKey}, for a connection,
 * into a `Buffer` the caller wipes; nothing else in this class or in the wire types can return it. Without
 * `QAAP_SECRETS_KEYS` the cipher passes values through (development), and in production a key is refused instead of
 * being stored in the clear (`sealing-unavailable`).
 *
 * **One key pair per server**, not per user: a leaked or revoked key costs one server, the public line a user pastes
 * is useless anywhere else, and deleting a server deletes its key. The price is one `authorized_keys` line per
 * server, which the user has to add anyway.
 */
export class QaapRemoteSshRegistry {

    protected readonly databasePath: string;
    protected readonly cipher: QaapSecretCipher;
    protected readonly connections: QaapSqliteConnectionRegistry;
    protected readonly validator: QaapRemoteSshHostValidator;
    protected readonly keys: QaapRemoteSshKeyService;
    protected readonly policy: QaapRemoteHostKeyPolicy;
    protected readonly now: () => number;
    protected readonly env: NodeJS.ProcessEnv;
    protected readonly preparedConnections = new WeakSet<QaapSqliteConnection>();

    constructor(options: QaapRemoteSshRegistryOptions) {
        this.env = options.env ?? process.env;
        this.databasePath = options.databasePath ?? resolveQaapRemoteSshDatabasePath(this.env);
        this.cipher = options.cipher ?? QaapSecretCipher.fromEnvironment(this.env);
        this.connections = options.connections ?? QaapSqliteConnectionRegistry.shared;
        this.validator = options.validator;
        this.keys = options.keys;
        this.policy = options.policy;
        this.now = options.now ?? Date.now;
        // Open eagerly so an unwritable directory fails at startup, not on the first request.
        this.connection();
    }

    list(ownerLogin: string): QaapRemoteSshHostRecord[] {
        const owner = this.owner(ownerLogin);
        const rows = this.connection().prepare(
            'SELECT * FROM remote_ssh_hosts WHERE owner = ? ORDER BY created_at, id',
        ).all(owner) as unknown as HostRow[];
        return rows.map(row => this.fromRow(row));
    }

    get(ownerLogin: string, id: string): QaapRemoteSshHostRecord | undefined {
        const owner = this.owner(ownerLogin);
        const row = this.connection().prepare(
            'SELECT * FROM remote_ssh_hosts WHERE owner = ? AND id = ?',
        ).get(owner, id) as unknown as HostRow | undefined;
        return row ? this.fromRow(row) : undefined;
    }

    /** Registers a server and generates (or imports) its key. Enforces the host and the daily limits. */
    create(ownerLogin: string, input: QaapRemoteSshHostInput): QaapRemoteSshHostRecord {
        const owner = this.owner(ownerLogin);
        const label = this.checkedLabel(input?.label);
        const username = this.checkedUsername(input?.username);
        const port = this.checkedPort(input?.port);
        const host = this.checkedHost(input?.host);
        this.assertSealingAvailable();
        const pair = this.keyPair(input?.privateKey);
        const id = randomUUID();
        const now = this.now();
        return this.transaction(connection => {
            const duplicate = connection.prepare(
                'SELECT 1 AS present FROM remote_ssh_hosts WHERE owner = ? AND host = ? AND port = ? AND username = ?',
            ).get(owner, host, port, username);
            if (duplicate) {
                throw new QaapRemoteSshRegistryError('host-exists', 'This server is already registered for that user name');
            }
            if (this.count(connection, 'SELECT COUNT(*) AS total FROM remote_ssh_hosts WHERE owner = ?', owner) >= QAAP_REMOTE_SSH_MAX_HOSTS) {
                throw new QaapRemoteSshRegistryError('host-limit', `At most ${QAAP_REMOTE_SSH_MAX_HOSTS} servers per user`);
            }
            if (this.createdSince(connection, owner, now - DAY_MS) >= QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY) {
                throw new QaapRemoteSshRegistryError('daily-limit', `At most ${QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY} servers can be added per day`);
            }
            connection.prepare('DELETE FROM remote_ssh_creations WHERE owner = ? AND created_at < ?').run(owner, now - CREATION_RETENTION_MS);
            connection.prepare('INSERT INTO remote_ssh_creations (owner, id, created_at) VALUES (?, ?, ?)').run(owner, id, now);
            connection.prepare(`
                INSERT INTO remote_ssh_hosts
                    (owner, id, label, host, port, username, host_key_algorithm, host_key_fingerprint, host_key_confirmed_at,
                     private_key, public_key_type, public_key, key_fingerprint, key_imported, key_created_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                owner, id, label, host, port, username,
                this.seal(owner, id, 'privateKey', pair.privateKey),
                pair.type, pair.publicKeyBase64, pair.fingerprint, input?.privateKey ? 1 : 0, now, now, now,
            );
            return this.requireRecord(connection, owner, id);
        });
    }

    /** Replaces the key of a server (a new generated pair, or the private key given). The old key stops being used at once. */
    regenerateKey(ownerLogin: string, id: string, input: QaapRemoteSshKeyInput = {}): QaapRemoteSshHostRecord {
        const owner = this.owner(ownerLogin);
        this.assertSealingAvailable();
        const pair = this.keyPair(input?.privateKey);
        const now = this.now();
        return this.transaction(connection => {
            this.requireRow(connection, owner, id);
            const regenerations = this.count(connection,
                'SELECT COUNT(*) AS total FROM remote_ssh_key_regenerations WHERE owner = ? AND host_id = ? AND created_at > ?', owner, id, now - DAY_MS);
            if (regenerations >= QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY) {
                throw new QaapRemoteSshRegistryError('key-limit', `At most ${QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY} key replacements per server per day`);
            }
            connection.prepare('DELETE FROM remote_ssh_key_regenerations WHERE owner = ? AND host_id = ? AND created_at < ?').run(owner, id, now - CREATION_RETENTION_MS);
            connection.prepare('INSERT INTO remote_ssh_key_regenerations (owner, host_id, created_at) VALUES (?, ?, ?)').run(owner, id, now);
            connection.prepare(`
                UPDATE remote_ssh_hosts
                SET private_key = ?, public_key_type = ?, public_key = ?, key_fingerprint = ?, key_imported = ?, key_created_at = ?, updated_at = ?
                WHERE owner = ? AND id = ?
            `).run(
                this.seal(owner, id, 'privateKey', pair.privateKey), pair.type, pair.publicKeyBase64, pair.fingerprint,
                input?.privateKey ? 1 : 0, now, now, owner, id,
            );
            return this.requireRecord(connection, owner, id);
        });
    }

    /** Removes the server with its key and its confirmed fingerprint. Does not give the daily slot back. */
    remove(ownerLogin: string, id: string): boolean {
        const owner = this.owner(ownerLogin);
        return this.transaction(connection => {
            connection.prepare('DELETE FROM remote_ssh_key_regenerations WHERE owner = ? AND host_id = ?').run(owner, id);
            return Number(connection.prepare('DELETE FROM remote_ssh_hosts WHERE owner = ? AND id = ?').run(owner, id).changes) > 0;
        });
    }

    /**
     * Stores the host key the user confirmed. Idempotent for the same key; a different key must be forgotten first
     * (`host-key-conflict`), so a stray request can never silently replace what the user once verified.
     */
    confirmHostKey(ownerLogin: string, id: string, pin: QaapRemoteSshHostKeyPin): QaapRemoteSshHostRecord {
        const owner = this.owner(ownerLogin);
        const checked = this.policy.parsePin(pin?.algorithm, pin?.fingerprint);
        if (!checked) {
            throw new QaapRemoteSshRegistryError('invalid-input', 'The host key fingerprint is not valid');
        }
        const now = this.now();
        return this.transaction(connection => {
            const current = this.requireRecord(connection, owner, id);
            if (current.hostKey) {
                if (current.hostKey.algorithm === checked.algorithm && current.hostKey.fingerprint === checked.fingerprint) {
                    return current;
                }
                throw new QaapRemoteSshRegistryError('host-key-conflict', 'A different host key is already confirmed; forget it first');
            }
            connection.prepare(`
                UPDATE remote_ssh_hosts
                SET host_key_algorithm = ?, host_key_fingerprint = ?, host_key_confirmed_at = ?, updated_at = ?
                WHERE owner = ? AND id = ?
            `).run(checked.algorithm, checked.fingerprint, now, now, owner, id);
            return this.requireRecord(connection, owner, id);
        });
    }

    /** Forgets the confirmed host key: the next connection asks again. */
    forgetHostKey(ownerLogin: string, id: string): QaapRemoteSshHostRecord {
        const owner = this.owner(ownerLogin);
        const now = this.now();
        return this.transaction(connection => {
            this.requireRow(connection, owner, id);
            connection.prepare(`
                UPDATE remote_ssh_hosts
                SET host_key_algorithm = NULL, host_key_fingerprint = NULL, host_key_confirmed_at = NULL, updated_at = ?
                WHERE owner = ? AND id = ?
            `).run(now, owner, id);
            return this.requireRecord(connection, owner, id);
        });
    }

    /** The confirmed host key of a server, if any. */
    hostKey(ownerLogin: string, id: string): QaapRemoteSshHostKeyState | undefined {
        return this.get(ownerLogin, id)?.hostKey;
    }

    /**
     * Opens the private key for a connection, in memory only. For the connection manager of F2b, never for an
     * endpoint: the caller must zero the buffer when the handshake is done.
     *
     * Known limit: `QaapSecretCipher.decrypt` only returns a `string`, so the plain key also exists once as an
     * immutable JS string until the garbage collector frees it; zeroing the returned buffer cannot reach that copy.
     * See `doc/qaap-remote-ssh-design.md` §3.4.
     */
    openPrivateKey(ownerLogin: string, id: string): Buffer {
        const owner = this.owner(ownerLogin);
        const row = this.requireRow(this.connection(), owner, id);
        try {
            // With sealing on, a plain-text value is not something this registry wrote: refuse it instead of using it.
            if (this.cipher.isEnabled() && !this.cipher.isEncrypted(row.private_key)) {
                throw new Error('stored key is not sealed');
            }
            return Buffer.from(this.cipher.decrypt(row.private_key, QaapRemoteSshRegistry.aad(owner, id, 'privateKey')), 'utf8');
        } catch {
            throw new QaapRemoteSshRegistryError('invalid-key', nls.localize('theia/qaap-remote/storedKeyUnreadable', 'The stored key can no longer be opened; generate a new one'));
        }
    }

    /** How many servers the owner can still add today. */
    creationsLeftToday(ownerLogin: string): number {
        const owner = this.owner(ownerLogin);
        const used = this.createdSince(this.connection(), owner, this.now() - DAY_MS);
        return Math.max(0, QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY - used);
    }

    /** Browser-safe projection: the public half of the key and the confirmed fingerprint, nothing else. */
    summarize(record: QaapRemoteSshHostRecord): QaapRemoteSshHostSummary {
        const pair = { type: record.publicKeyType, publicKeyBase64: record.publicKeyBase64 };
        return {
            id: record.id,
            label: record.label,
            host: record.host,
            port: record.port,
            username: record.username,
            status: record.hostKey ? 'host-key-confirmed' : 'pending-host-key',
            ...(record.hostKey ? { hostKey: record.hostKey } : {}),
            publicKey: this.keys.publicKey(pair),
            keyFingerprint: record.keyFingerprint,
            authorizedKeysLine: this.keys.authorizedKeysLine(pair, record.owner),
            importedKey: record.importedKey,
            keyCreatedAt: record.keyCreatedAt,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
    }

    /** The whole list as the endpoint sends it. */
    summarizeList(ownerLogin: string): QaapRemoteSshHostList {
        return {
            hosts: this.list(ownerLogin).map(record => this.summarize(record)),
            max: QAAP_REMOTE_SSH_MAX_HOSTS,
            creationsLeftToday: this.creationsLeftToday(ownerLogin),
        };
    }

    // TODO(#655): the owner is still the GitHub LOGIN. PR #655 (`feat/session-github-id`) adds
    // `QaapAuthSessionUser.stableGithubId(user)`. When it is merged: take the id from the session in the endpoint, add the
    // `owner_github_id` column, put the id in the AAD (`ssh:<login>:<githubId>:<hostId>:<field>`), check it on every read and
    // in `openPrivateKey`, and adopt the existing rows once. Until then a renamed-and-reclaimed login inherits its servers
    // (accepted risk; limit the rollout with QAAP_REMOTE_SSH_ALLOWED_LOGINS). See docs/HANDOFF.md.
    /** Canonical owner key (trimmed, lower-case). Throws `invalid-owner` for an empty login. */
    static normalizeOwner(login: string): string {
        const owner = typeof login === 'string' ? login.trim().toLowerCase() : '';
        if (!owner) {
            throw new QaapRemoteSshRegistryError('invalid-owner', 'A remote server needs an authenticated owner');
        }
        return owner;
    }

    /** AAD of a sealed field. The login is URI-encoded so no value can forge another login's context. */
    static aad(ownerLogin: string, hostId: string, field: string): string {
        return `ssh:${encodeURIComponent(ownerLogin)}:${hostId}:${field}`;
    }

    protected connection(): QaapSqliteConnection {
        const connection = this.connections.acquire(this.databasePath);
        if (!this.preparedConnections.has(connection)) {
            // Deleting a server must really overwrite its sealed key and fingerprint, not leave them in free pages.
            connection.database.exec('PRAGMA secure_delete = ON');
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
        return QaapRemoteSshRegistry.normalizeOwner(login);
    }

    protected seal(owner: string, id: string, field: string, plain: string): string {
        return this.cipher.encrypt(plain, QaapRemoteSshRegistry.aad(owner, id, field));
    }

    /** Never keep a private key in the clear in production: without `QAAP_SECRETS_KEYS` the cipher would store it as is. */
    protected assertSealingAvailable(): void {
        if (!this.cipher.isEnabled() && this.env.NODE_ENV === 'production') {
            throw new QaapRemoteSshRegistryError('sealing-unavailable', 'Keys cannot be stored: QAAP_SECRETS_KEYS is not configured');
        }
    }

    protected keyPair(privateKey: string | undefined): QaapRemoteSshKeyPair {
        if (privateKey === undefined) {
            return this.keys.generate();
        }
        try {
            return this.keys.read(privateKey);
        } catch (error) {
            if (error instanceof QaapRemoteSshKeyError) {
                throw new QaapRemoteSshRegistryError('invalid-key', error.message);
            }
            throw error;
        }
    }

    protected count(connection: QaapSqliteConnection, sql: string, ...parameters: Array<string | number>): number {
        const row = connection.prepare(sql).get(...parameters) as { total?: number | bigint } | undefined;
        return Number(row?.total ?? 0);
    }

    protected createdSince(connection: QaapSqliteConnection, owner: string, since: number): number {
        const row = connection.prepare(
            'SELECT COUNT(*) AS total FROM remote_ssh_creations WHERE owner = ? AND created_at > ?',
        ).get(owner, since) as { total?: number | bigint } | undefined;
        return Number(row?.total ?? 0);
    }

    protected requireRecord(connection: QaapSqliteConnection, owner: string, id: string): QaapRemoteSshHostRecord {
        return this.fromRow(this.requireRow(connection, owner, id));
    }

    protected requireRow(connection: QaapSqliteConnection, owner: string, id: string): HostRow {
        const row = typeof id === 'string'
            ? connection.prepare('SELECT * FROM remote_ssh_hosts WHERE owner = ? AND id = ?').get(owner, id) as unknown as HostRow | undefined
            : undefined;
        if (!row) {
            throw new QaapRemoteSshRegistryError('not-found', 'Remote server not found');
        }
        return row;
    }

    protected fromRow(row: HostRow): QaapRemoteSshHostRecord {
        const pinned = row.host_key_algorithm && row.host_key_fingerprint && row.host_key_confirmed_at !== null;
        return {
            id: row.id,
            owner: row.owner,
            label: row.label,
            host: row.host,
            port: Number(row.port),
            username: row.username,
            ...(pinned ? {
                hostKey: {
                    algorithm: row.host_key_algorithm!,
                    fingerprint: row.host_key_fingerprint!,
                    confirmedAt: Number(row.host_key_confirmed_at),
                },
            } : {}),
            publicKeyType: row.public_key_type,
            publicKeyBase64: row.public_key,
            keyFingerprint: row.key_fingerprint,
            importedKey: row.key_imported === 1,
            keyCreatedAt: Number(row.key_created_at),
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
        };
    }

    protected checkedLabel(label: unknown): string {
        const trimmed = typeof label === 'string' ? label.trim() : '';
        if (!trimmed || trimmed.length > QAAP_REMOTE_SSH_MAX_LABEL_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
            throw new QaapRemoteSshRegistryError('invalid-input', `The name must be 1–${QAAP_REMOTE_SSH_MAX_LABEL_LENGTH} characters`);
        }
        return trimmed;
    }

    protected checkedUsername(username: unknown): string {
        if (typeof username !== 'string' || username.length > QAAP_REMOTE_SSH_MAX_USERNAME_LENGTH || !QAAP_REMOTE_SSH_USERNAME_PATTERN.test(username)) {
            throw new QaapRemoteSshRegistryError('invalid-input', 'The user name is not valid');
        }
        return username;
    }

    protected checkedPort(port: unknown): number {
        if (port !== undefined && port !== QAAP_REMOTE_SSH_DEFAULT_PORT) {
            throw new QaapRemoteSshRegistryError('invalid-input', `Only port ${QAAP_REMOTE_SSH_DEFAULT_PORT} is supported`);
        }
        return QAAP_REMOTE_SSH_DEFAULT_PORT;
    }

    protected checkedHost(host: unknown): string {
        const verdict = this.validator.validate(host);
        if (!verdict.ok) {
            throw new QaapRemoteSshRegistryError('invalid-host', verdict.message);
        }
        return verdict.host;
    }
}
