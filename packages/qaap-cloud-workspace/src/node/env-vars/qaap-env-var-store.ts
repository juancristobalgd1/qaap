// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_SKIP_AUTH_USER_LOGIN } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnection, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_ENV_VARS_ALL_PROJECTS_SCOPE,
    QAAP_ENV_VARS_MAX_PER_SCOPE,
    QAAP_ENV_VARS_VALUE_MAX_BYTES,
    QaapEnvVarImportEntry,
    QaapEnvVarSummary,
    QaapEnvVarUpsertRequest,
    isQaapEnvVarScope,
} from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { QaapHarnessEnvSecretStore, QaapKeychainWaitingError } from '../qaap-harness-env-secret-store';
import { isQaapHarnessEnvSecretRuntime, isQaapRemoteBackendRuntime } from '../qaap-harness-launch-overrides';
import { isQaapHostedOrTenantBackendRuntime } from '../qaap-docker-control-plane';
import { checkQaapEnvVarNameOnBackend } from './qaap-env-var-names';

/** Environment variable that moves the index database (tests, operators). */
export const QAAP_ENV_VARS_DB_PATH_ENV = 'QAAP_ENV_VARS_DB_PATH';

/**
 * Own SQLite file, like the user MCP registry: adding a step to the shared migrations would raise `user_version`
 * of every Qaap store and a rollback would refuse to open them. The table is created idempotently.
 *
 * `sealed` is the value sealed with `QaapSecretCipher` (hosted/tenant/SSH backends). It stays NULL on the desktop,
 * where the value lives in the OS credential store and this table is only the non-secret index.
 */
const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS user_env_vars (
        owner TEXT NOT NULL,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        sealed TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, scope, name)
    );
`;

export type QaapEnvVarStoreErrorCode =
    | 'invalid-owner'
    | 'invalid-scope'
    | 'invalid-name'
    | 'reserved-name'
    | 'invalid-value'
    | 'value-too-large'
    | 'value-required'
    | 'limit-reached'
    | 'name-taken'
    | 'not-found'
    | 'encryption-unavailable'
    | 'storage-failed'
    | 'keychain-waiting';

/** Stable, value-free error: callers branch on `code`; the message is for logs and tests. */
export class QaapEnvVarStoreError extends Error {
    constructor(readonly code: QaapEnvVarStoreErrorCode, message: string) {
        super(message);
        this.name = 'QaapEnvVarStoreError';
    }
}

export interface QaapEnvVarStoreOptions {
    readonly databasePath?: string;
    readonly cipher?: QaapSecretCipher;
    readonly connections?: QaapSqliteConnectionRegistry;
    /** Where values live. Default: the OS credential store on the local desktop app, sealed rows everywhere else. */
    readonly mode?: 'keychain' | 'sealed';
    /** Whether a sealed store must refuse to run without `QAAP_SECRETS_KEYS` (hosted, tenant and SSH backends). */
    readonly requireEncryption?: boolean;
}

interface IndexRow {
    owner: string;
    scope: string;
    name: string;
    sealed: string | null;
    updated_at: number;
}

/** Result of storing one import entry. */
export type QaapEnvVarStoredEntry = QaapEnvVarImportEntry;

/**
 * The user's environment variables (Settings → Environment variables), per owner and scope (`all` or a project's
 * `github:owner/repo`).
 *
 * - Desktop: the value is in the OS credential store through {@link QaapHarnessEnvSecretStore} (same keychain
 *   service and 0600 file fallback as the harness variables, accounts under `envvars:<owner>:<scope>`); SQLite
 *   keeps only names and timestamps.
 * - Hosted / tenant / SSH backend: the value is sealed with `QaapSecretCipher` (AES-256-GCM, AAD
 *   `env:<login>:<scope>:<name>`, so a row copied to another user, scope or name no longer opens). Without
 *   `QAAP_SECRETS_KEYS` those runtimes refuse to store anything instead of writing plain text.
 *
 * Values never leave the backend through the API; only {@link resolve} (spawn-time injection) reads them.
 * Every method takes the owner as an argument and never reads or lists another owner's rows.
 */
@injectable()
export class QaapEnvVarStore {

    @inject(QaapHarnessEnvSecretStore) @optional()
    protected readonly secrets: QaapHarnessEnvSecretStore | undefined;

    protected options: QaapEnvVarStoreOptions = {};
    protected cipherInstance: QaapSecretCipher | undefined;
    protected readonly preparedConnections = new WeakSet<QaapSqliteConnection>();

    /** Overrides the storage location, cipher or mode. Used by tests; production uses the defaults. */
    configure(options: QaapEnvVarStoreOptions): this {
        this.options = options;
        this.cipherInstance = options.cipher;
        return this;
    }

    /** Canonical owner key. A backend without authentication (local single user) owns its variables as `_dev`. */
    static normalizeOwner(login: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
        const owner = typeof login === 'string' ? login.trim().toLowerCase() : '';
        if (owner) {
            return owner;
        }
        return isQaapHostedOrTenantBackendRuntime(env) ? undefined : QAAP_SKIP_AUTH_USER_LOGIN;
    }

    list(ownerLogin: string, scope: string): QaapEnvVarSummary[] {
        const owner = this.requireOwner(ownerLogin);
        this.requireScope(scope);
        return this.rows(owner, scope).map(row => this.summarize(row));
    }

    /** Creates, replaces or renames a variable. The value of a rename without `value` is carried over. */
    async upsert(ownerLogin: string, request: QaapEnvVarUpsertRequest): Promise<QaapEnvVarSummary> {
        const owner = this.requireOwner(ownerLogin);
        this.requireScope(request.scope);
        this.requireName(request.name);
        const from = request.renameFrom ?? request.name;
        if (request.renameFrom !== undefined && request.renameFrom !== request.name) {
            this.requireName(request.renameFrom);
        }
        const existing = this.row(owner, request.scope, from);
        if (request.renameFrom !== undefined && !existing) {
            throw new QaapEnvVarStoreError('not-found', 'The variable to edit does not exist');
        }
        if (from !== request.name && this.row(owner, request.scope, request.name)) {
            throw new QaapEnvVarStoreError('name-taken', 'A variable with this name already exists');
        }
        if (!existing && request.value === undefined) {
            throw new QaapEnvVarStoreError('value-required', 'A new variable needs a value');
        }
        if (!existing && this.count(owner, request.scope) >= QAAP_ENV_VARS_MAX_PER_SCOPE) {
            throw new QaapEnvVarStoreError('limit-reached', `At most ${QAAP_ENV_VARS_MAX_PER_SCOPE} variables per scope`);
        }
        let value: string;
        if (request.value !== undefined) {
            value = this.checkedValue(request.value);
        } else {
            const stored = await this.readValueForWrite(owner, request.scope, from, existing!);
            if (stored === undefined) {
                throw new QaapEnvVarStoreError('value-required', 'The stored value cannot be read; enter it again');
            }
            value = stored;
        }
        // Sealing first: a sealed store without keys must fail before anything is written.
        const sealed = this.sealOf(owner, request.scope, request.name, value);
        await this.writeKeychainValue(owner, request.scope, request.name, value);
        const renamedFrom = existing && from !== request.name ? from : undefined;
        const row = this.writeIndex(owner, request.scope, request.name, renamedFrom, sealed);
        if (renamedFrom !== undefined) {
            await this.deleteValue(owner, request.scope, renamedFrom);
        }
        return this.summarize(row);
    }

    async remove(ownerLogin: string, scope: string, name: string): Promise<boolean> {
        const owner = this.requireOwner(ownerLogin);
        this.requireScope(scope);
        if (!this.row(owner, scope, name)) {
            return false;
        }
        await this.deleteValueForWrite(owner, scope, name);
        this.transaction(connection => {
            connection.prepare('DELETE FROM user_env_vars WHERE owner = ? AND scope = ? AND name = ?').run(owner, scope, name);
        });
        return true;
    }

    /** Classifies parsed `.env` entries against the scope (`new`, `overwrite`, refused) without storing anything. */
    classifyImport(ownerLogin: string, scope: string, entries: readonly { name: string; value: string; line: number }[]): QaapEnvVarStoredEntry[] {
        const owner = this.requireOwner(ownerLogin);
        this.requireScope(scope);
        const known = new Set(this.rows(owner, scope).map(row => row.name));
        let free = QAAP_ENV_VARS_MAX_PER_SCOPE - known.size;
        return entries.map(entry => {
            const issue = checkQaapEnvVarNameOnBackend(entry.name);
            if (issue) {
                return { name: entry.name, line: entry.line, status: issue === 'reserved' ? 'reserved' : 'invalid' } as const;
            }
            if (entry.value.includes('\0') || Buffer.byteLength(entry.value, 'utf8') > QAAP_ENV_VARS_VALUE_MAX_BYTES) {
                return { name: entry.name, line: entry.line, status: 'too-large' } as const;
            }
            if (known.has(entry.name)) {
                return { name: entry.name, line: entry.line, status: 'overwrite' } as const;
            }
            if (free <= 0) {
                return { name: entry.name, line: entry.line, status: 'over-limit' } as const;
            }
            free--;
            return { name: entry.name, line: entry.line, status: 'new' } as const;
        });
    }

    /** Stores every entry {@link classifyImport} accepts (`new` and `overwrite`). Returns the classification. */
    async applyImport(ownerLogin: string, scope: string, entries: readonly { name: string; value: string; line: number }[]): Promise<QaapEnvVarStoredEntry[]> {
        const classified = this.classifyImport(ownerLogin, scope, entries);
        for (let index = 0; index < entries.length; index++) {
            const status = classified[index].status;
            if (status === 'new' || status === 'overwrite') {
                await this.upsert(ownerLogin, { scope, name: entries[index].name, value: entries[index].value });
            }
        }
        return classified;
    }

    /**
     * The variables a process of `ownerLogin` gets for the project `projectScope` (`github:owner/repo`, or none):
     * the `all` ones, overridden by the project's own of the same name. A value that cannot be read (a rotated
     * key, a keychain failure) is skipped; the failure is logged by name count only.
     */
    async resolve(ownerLogin: string, projectScope: string | undefined): Promise<Record<string, string>> {
        const owner = QaapEnvVarStore.normalizeOwner(ownerLogin);
        if (!owner) {
            return {};
        }
        const result: Record<string, string> = {};
        let unreadable = 0;
        const scopes = projectScope && projectScope !== QAAP_ENV_VARS_ALL_PROJECTS_SCOPE && isQaapEnvVarScope(projectScope)
            ? [QAAP_ENV_VARS_ALL_PROJECTS_SCOPE, projectScope]
            : [QAAP_ENV_VARS_ALL_PROJECTS_SCOPE];
        for (const scope of scopes) {
            for (const row of this.rows(owner, scope)) {
                const value = await this.readValue(owner, scope, row.name, row).catch((error: unknown) => {
                    // The keychain is waiting for the person: the spawn must end, not start without the variables.
                    if (error instanceof QaapKeychainWaitingError) {
                        throw error;
                    }
                    return undefined;
                });
                if (value === undefined) {
                    unreadable++;
                } else {
                    result[row.name] = value;
                }
            }
        }
        if (unreadable > 0) {
            console.warn(`[qaap-env-vars] ${unreadable} stored variable(s) could not be read and were not applied.`);
        }
        return result;
    }

    /** Whether values live in the OS credential store (desktop) rather than sealed in SQLite. */
    usesKeychain(): boolean {
        return (this.options.mode ?? (isQaapHarnessEnvSecretRuntime() ? 'keychain' : 'sealed')) === 'keychain';
    }

    protected requiresEncryption(): boolean {
        return this.options.requireEncryption
            ?? (isQaapHostedOrTenantBackendRuntime() || isQaapTenantBackendMode() || isQaapRemoteBackendRuntime());
    }

    protected cipher(): QaapSecretCipher {
        this.cipherInstance ??= QaapSecretCipher.fromEnvironment();
        return this.cipherInstance;
    }

    // ----- value storage -----

    protected keychainScope(owner: string, scope: string): string {
        return `envvars:${owner}:${scope}`;
    }

    protected aad(owner: string, scope: string, name: string): string {
        return `env:${encodeURIComponent(owner)}:${scope}:${name}`;
    }

    /** The sealed column for a write: undefined in keychain mode. Throws when sealing is required but unavailable. */
    protected sealOf(owner: string, scope: string, name: string, value: string): string | undefined {
        if (this.usesKeychain()) {
            return undefined;
        }
        if (this.requiresEncryption() && !this.cipher().isEnabled()) {
            throw new QaapEnvVarStoreError('encryption-unavailable', 'QAAP_SECRETS_KEYS is not configured: environment variables are not stored in plain text here');
        }
        return this.cipher().encrypt(value, this.aad(owner, scope, name));
    }

    protected async writeKeychainValue(owner: string, scope: string, name: string, value: string): Promise<void> {
        if (!this.usesKeychain()) {
            return;
        }
        if (!this.secrets) {
            throw new QaapEnvVarStoreError('storage-failed', 'The credential store is not available');
        }
        try {
            await this.secrets.set(this.keychainScope(owner, scope), name, value);
        } catch (error) {
            if (error instanceof QaapKeychainWaitingError) {
                throw new QaapEnvVarStoreError('keychain-waiting', 'The credential store is waiting for permission');
            }
            throw new QaapEnvVarStoreError('storage-failed', 'The variable could not be saved');
        }
    }

    protected async readValue(owner: string, scope: string, name: string, row: IndexRow): Promise<string | undefined> {
        if (this.usesKeychain()) {
            return this.secrets?.get(this.keychainScope(owner, scope), name);
        }
        return row.sealed === null ? undefined : this.cipher().decrypt(row.sealed, this.aad(owner, scope, name));
    }

    /** {@link readValue} for an edit that keeps the stored value: a waiting keychain is a store error, not an empty value. */
    protected async readValueForWrite(owner: string, scope: string, name: string, row: IndexRow): Promise<string | undefined> {
        try {
            return await this.readValue(owner, scope, name, row);
        } catch (error) {
            if (error instanceof QaapKeychainWaitingError) {
                throw new QaapEnvVarStoreError('keychain-waiting', 'The credential store is waiting for permission');
            }
            throw error;
        }
    }

    protected async deleteValue(owner: string, scope: string, name: string): Promise<void> {
        if (this.usesKeychain()) {
            await this.secrets?.delete(this.keychainScope(owner, scope), name);
        }
    }

    /** {@link deleteValue} for a removal or a rename: a waiting keychain is a store error the endpoint answers. */
    protected async deleteValueForWrite(owner: string, scope: string, name: string): Promise<void> {
        try {
            await this.deleteValue(owner, scope, name);
        } catch (error) {
            if (error instanceof QaapKeychainWaitingError) {
                throw new QaapEnvVarStoreError('keychain-waiting', 'The credential store is waiting for permission');
            }
            throw error;
        }
    }

    // ----- index -----

    protected summarize(row: IndexRow): QaapEnvVarSummary {
        return { name: row.name, scope: row.scope, hasValue: true, updatedAt: row.updated_at };
    }

    protected rows(owner: string, scope: string): IndexRow[] {
        return this.connection().prepare('SELECT * FROM user_env_vars WHERE owner = ? AND scope = ? ORDER BY name')
            .all(owner, scope) as unknown as IndexRow[];
    }

    protected row(owner: string, scope: string, name: string): IndexRow | undefined {
        return this.connection().prepare('SELECT * FROM user_env_vars WHERE owner = ? AND scope = ? AND name = ?')
            .get(owner, scope, name) as unknown as IndexRow | undefined;
    }

    protected count(owner: string, scope: string): number {
        const result = this.connection().prepare('SELECT COUNT(*) AS total FROM user_env_vars WHERE owner = ? AND scope = ?')
            .get(owner, scope) as { total?: number | bigint } | undefined;
        return Number(result?.total ?? 0);
    }

    protected writeIndex(owner: string, scope: string, name: string, renamedFrom: string | undefined, sealed: string | undefined): IndexRow {
        const now = Date.now();
        this.transaction(connection => {
            if (renamedFrom !== undefined) {
                connection.prepare('DELETE FROM user_env_vars WHERE owner = ? AND scope = ? AND name = ?').run(owner, scope, renamedFrom);
            }
            connection.prepare(`
                INSERT INTO user_env_vars (owner, scope, name, sealed, updated_at) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (owner, scope, name) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at
            `).run(owner, scope, name, sealed ?? null, now);
        });
        return { owner, scope, name, sealed: sealed ?? null, updated_at: now };
    }

    protected connection(): QaapSqliteConnection {
        const connections = this.options.connections ?? QaapSqliteConnectionRegistry.shared;
        const connection = connections.acquire(this.options.databasePath ?? QaapEnvVarStore.defaultDatabasePath());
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

    /** `~/.qaap/env-vars.sqlite`, unless `QAAP_ENV_VARS_DB_PATH` points elsewhere. */
    static defaultDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
        return env[QAAP_ENV_VARS_DB_PATH_ENV]?.trim() || path.join(os.homedir(), '.qaap', 'env-vars.sqlite');
    }

    // ----- validation -----

    protected requireOwner(login: string): string {
        const owner = QaapEnvVarStore.normalizeOwner(login);
        if (!owner) {
            throw new QaapEnvVarStoreError('invalid-owner', 'Environment variables need an authenticated owner');
        }
        return owner;
    }

    protected requireScope(scope: string): void {
        if (!isQaapEnvVarScope(scope)) {
            throw new QaapEnvVarStoreError('invalid-scope', 'Unknown scope');
        }
    }

    protected requireName(name: string): void {
        const issue = checkQaapEnvVarNameOnBackend(name);
        if (issue) {
            throw new QaapEnvVarStoreError(issue === 'reserved' ? 'reserved-name' : 'invalid-name', 'This variable name is not allowed');
        }
    }

    protected checkedValue(value: unknown): string {
        if (typeof value !== 'string' || value.includes('\0')) {
            throw new QaapEnvVarStoreError('invalid-value', 'The value is not valid text');
        }
        if (Buffer.byteLength(value, 'utf8') > QAAP_ENV_VARS_VALUE_MAX_BYTES) {
            throw new QaapEnvVarStoreError('value-too-large', 'The value is too large');
        }
        return value;
    }
}
