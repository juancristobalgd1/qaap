// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnection, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapRelayedExternalTaskSourceId } from '../common/qaap-external-task';

/** `~/.qaap/external-integrations.sqlite`, unless `QAAP_EXTERNAL_INTEGRATIONS_DB_PATH` points elsewhere. */
export const QAAP_EXTERNAL_INTEGRATIONS_DB_PATH_ENV = 'QAAP_EXTERNAL_INTEGRATIONS_DB_PATH';

export function resolveQaapExternalIntegrationsDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
    return env[QAAP_EXTERNAL_INTEGRATIONS_DB_PATH_ENV]?.trim() || path.join(os.homedir(), '.qaap', 'external-integrations.sqlite');
}

/** Durable delivery dedup: Linear retries for up to ~7 h, Slack for minutes. */
export const QAAP_EXTERNAL_INTEGRATION_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
/** A handle nobody touched for a week is forgotten (the tenant's outbox drops its entries at the same age). */
export const QAAP_EXTERNAL_INTEGRATION_HANDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The most replies one handle may post: a runaway or lying tenant cannot flood an issue or a thread. */
export const QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE = 20;

export type QaapExternalIntegrationScopeKind = 'team' | 'project' | 'channel';

export interface QaapExternalIntegrationOwner {
    readonly login: string;
    readonly githubId: number;
}

/** An app installed in a Linear (or Slack) workspace. Tokens never leave this process in the clear except to the source. */
export interface QaapExternalIntegrationInstallation {
    readonly source: QaapRelayedExternalTaskSourceId;
    readonly workspaceId: string;
    readonly workspaceName: string;
    /** The app's own user in that workspace (Linear: `viewer.id` of the app token). */
    readonly appUserId: string;
    readonly installedBy: QaapExternalIntegrationOwner;
    readonly expiresAt?: number;
    /** Set when the source refused the refresh for good: the installation needs a new install. */
    readonly brokenAt?: number;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export interface QaapExternalIntegrationTokens {
    readonly accessToken: string;
    readonly refreshToken?: string;
    readonly expiresAt?: number;
}

/** An external user (Linear user, Slack user) bound to one Qaap account. */
export interface QaapExternalIntegrationLink {
    readonly source: QaapRelayedExternalTaskSourceId;
    readonly workspaceId: string;
    readonly externalUserId: string;
    readonly externalName: string;
    readonly owner: QaapExternalIntegrationOwner;
    readonly createdAt: number;
}

/** The default repository of a Linear team/project or a Slack channel. A default only: never an authorization. */
export interface QaapExternalIntegrationRepoMapping {
    readonly source: QaapRelayedExternalTaskSourceId;
    readonly workspaceId: string;
    readonly scopeKind: QaapExternalIntegrationScopeKind;
    readonly scopeId: string;
    readonly scopeName: string;
    readonly owner: string;
    readonly repo: string;
    readonly repositoryId: number;
    readonly setByLogin: string;
    readonly setAt: number;
}

/**
 * One relayed trigger the control plane handed to a tenant: the opaque `handle` the tenant echoes, and — only here —
 * where its replies go (`target`: a Linear agent session, a Slack channel and thread).
 */
export interface QaapExternalIntegrationOpenTask {
    readonly handle: string;
    readonly source: QaapRelayedExternalTaskSourceId;
    readonly workspaceId: string;
    readonly owner: QaapExternalIntegrationOwner;
    readonly target: Readonly<Record<string, string>>;
    readonly repository: { readonly owner: string; readonly repo: string; readonly repositoryId: number };
    readonly subjectKey: string;
    readonly conversationId?: string;
    /** Outbox keys already posted (idempotence across a lost ack). */
    readonly published: readonly string[];
    readonly replies: number;
    readonly lastSeq: number;
    readonly keepAliveAt?: number;
    readonly createdAt: number;
    readonly lastSeenAt: number;
}

export class QaapExternalIntegrationStoreError extends Error {
    constructor(readonly code: 'sealing-unavailable' | 'already-linked' | 'invalid-input', message: string) {
        super(message);
        this.name = 'QaapExternalIntegrationStoreError';
    }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS integration_installations (
    source TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    workspace_name TEXT NOT NULL,
    app_user_id TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at INTEGER,
    installed_by_login TEXT NOT NULL,
    installed_by_github_id INTEGER NOT NULL,
    broken_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (source, workspace_id)
);
CREATE TABLE IF NOT EXISTS integration_links (
    source TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    external_user_id TEXT NOT NULL,
    external_name TEXT NOT NULL,
    login TEXT NOT NULL,
    github_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (source, workspace_id, external_user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS integration_links_account ON integration_links (source, workspace_id, github_id);
CREATE TABLE IF NOT EXISTS integration_repo_mappings (
    source TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    scope_name TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    repository_id INTEGER NOT NULL,
    set_by_login TEXT NOT NULL,
    set_at INTEGER NOT NULL,
    PRIMARY KEY (source, workspace_id, scope_kind, scope_id)
);
CREATE TABLE IF NOT EXISTS integration_deliveries (
    source TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (source, delivery_id)
);
CREATE TABLE IF NOT EXISTS integration_open_tasks (
    handle TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    login TEXT NOT NULL,
    github_id INTEGER NOT NULL,
    target TEXT NOT NULL,
    repo_owner TEXT NOT NULL,
    repo_name TEXT NOT NULL,
    repository_id INTEGER NOT NULL,
    subject_key TEXT NOT NULL,
    conversation_id TEXT,
    published TEXT NOT NULL,
    replies INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    keep_alive_at INTEGER,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS integration_open_tasks_login ON integration_open_tasks (login);
`;

interface InstallationRow {
    source: string;
    workspace_id: string;
    workspace_name: string;
    app_user_id: string;
    access_token: string;
    refresh_token: string | null;
    expires_at: number | null;
    installed_by_login: string;
    installed_by_github_id: number;
    broken_at: number | null;
    created_at: number;
    updated_at: number;
}

interface LinkRow {
    source: string;
    workspace_id: string;
    external_user_id: string;
    external_name: string;
    login: string;
    github_id: number;
    created_at: number;
}

interface MappingRow {
    source: string;
    workspace_id: string;
    scope_kind: string;
    scope_id: string;
    scope_name: string;
    owner: string;
    repo: string;
    repository_id: number;
    set_by_login: string;
    set_at: number;
}

interface OpenTaskRow {
    handle: string;
    source: string;
    workspace_id: string;
    login: string;
    github_id: number;
    target: string;
    repo_owner: string;
    repo_name: string;
    repository_id: number;
    subject_key: string;
    conversation_id: string | null;
    published: string;
    replies: number;
    last_seq: number;
    keep_alive_at: number | null;
    created_at: number;
    last_seen_at: number;
}

export interface QaapExternalIntegrationStoreOptions {
    readonly databasePath?: string;
    readonly cipher?: QaapSecretCipher;
    readonly connections?: QaapSqliteConnectionRegistry;
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: () => number;
}

/**
 * Control-plane state of the relayed task sources (doc/qaap-external-task-linear.md): installed apps and their
 * tokens, account links, repository defaults, delivery dedup and the open handles with their reply targets. Never
 * opened by a tenant backend (its routes are control-plane paths and answer 404 there).
 *
 * Tokens are sealed with `QaapSecretCipher`, bound (AAD) to `external:<source>:<workspaceId>:<field>`, so a value
 * copied to another workspace or field no longer opens. Without `QAAP_SECRETS_KEYS` the cipher passes values through;
 * in production that is refused (`sealing-unavailable`) instead of storing a token in the clear.
 */
export class QaapExternalIntegrationStore {

    protected readonly databasePath: string;
    protected readonly cipher: QaapSecretCipher;
    protected readonly connections: QaapSqliteConnectionRegistry;
    protected readonly env: NodeJS.ProcessEnv;
    protected readonly now: () => number;
    protected readonly preparedConnections = new WeakSet<QaapSqliteConnection>();

    constructor(options: QaapExternalIntegrationStoreOptions = {}) {
        this.env = options.env ?? process.env;
        this.databasePath = options.databasePath ?? resolveQaapExternalIntegrationsDatabasePath(this.env);
        this.cipher = options.cipher ?? QaapSecretCipher.fromEnvironment(this.env);
        this.connections = options.connections ?? QaapSqliteConnectionRegistry.shared;
        this.now = options.now ?? Date.now;
    }

    static aad(source: string, workspaceId: string, field: string): string {
        return `external:${source}:${workspaceId}:${field}`;
    }

    // --- installations ---------------------------------------------------------------------------------------

    /** Whether tokens can be stored: always in development, only with `QAAP_SECRETS_KEYS` in production. */
    canSeal(): boolean {
        return this.cipher.isEnabled() || this.env.NODE_ENV !== 'production';
    }

    saveInstallation(input: Omit<QaapExternalIntegrationInstallation, 'createdAt' | 'updatedAt' | 'brokenAt'>, tokens: QaapExternalIntegrationTokens): void {
        this.assertSealingAvailable();
        const now = this.now();
        const existing = this.getInstallation(input.source, input.workspaceId);
        this.connection().prepare(`
            INSERT INTO integration_installations
                (source, workspace_id, workspace_name, app_user_id, access_token, refresh_token, expires_at,
                 installed_by_login, installed_by_github_id, broken_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT (source, workspace_id) DO UPDATE SET
                workspace_name = excluded.workspace_name, app_user_id = excluded.app_user_id,
                access_token = excluded.access_token, refresh_token = excluded.refresh_token, expires_at = excluded.expires_at,
                installed_by_login = excluded.installed_by_login, installed_by_github_id = excluded.installed_by_github_id,
                broken_at = NULL, updated_at = excluded.updated_at
        `).run(
            input.source, input.workspaceId, input.workspaceName.slice(0, 200), input.appUserId,
            this.seal(input.source, input.workspaceId, 'access', tokens.accessToken),
            tokens.refreshToken ? this.seal(input.source, input.workspaceId, 'refresh', tokens.refreshToken) : null,
            tokens.expiresAt ?? null, input.installedBy.login, input.installedBy.githubId, existing?.createdAt ?? now, now,
        );
    }

    getInstallation(source: QaapRelayedExternalTaskSourceId, workspaceId: string): QaapExternalIntegrationInstallation | undefined {
        const row = this.connection().prepare('SELECT * FROM integration_installations WHERE source = ? AND workspace_id = ?')
            .get(source, workspaceId) as unknown as InstallationRow | undefined;
        return row ? this.installationFromRow(row) : undefined;
    }

    listInstallations(source: QaapRelayedExternalTaskSourceId): QaapExternalIntegrationInstallation[] {
        return (this.connection().prepare('SELECT * FROM integration_installations WHERE source = ? ORDER BY created_at')
            .all(source) as unknown as InstallationRow[]).map(row => this.installationFromRow(row));
    }

    /** Opens the installation's tokens; only the token service calls this, right before talking to the source. */
    openTokens(source: QaapRelayedExternalTaskSourceId, workspaceId: string): QaapExternalIntegrationTokens | undefined {
        const row = this.connection().prepare('SELECT access_token, refresh_token, expires_at FROM integration_installations WHERE source = ? AND workspace_id = ?')
            .get(source, workspaceId) as unknown as Pick<InstallationRow, 'access_token' | 'refresh_token' | 'expires_at'> | undefined;
        if (!row) {
            return undefined;
        }
        return {
            accessToken: this.cipher.decrypt(row.access_token, QaapExternalIntegrationStore.aad(source, workspaceId, 'access')),
            ...(row.refresh_token ? { refreshToken: this.cipher.decrypt(row.refresh_token, QaapExternalIntegrationStore.aad(source, workspaceId, 'refresh')) } : {}),
            ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
        };
    }

    /** Stores refreshed tokens (the refresh token first and in the same statement: a rotated one must never be lost). */
    updateTokens(source: QaapRelayedExternalTaskSourceId, workspaceId: string, tokens: QaapExternalIntegrationTokens): void {
        this.assertSealingAvailable();
        this.connection().prepare(`
            UPDATE integration_installations SET access_token = ?, refresh_token = COALESCE(?, refresh_token), expires_at = ?, broken_at = NULL, updated_at = ?
            WHERE source = ? AND workspace_id = ?
        `).run(
            this.seal(source, workspaceId, 'access', tokens.accessToken),
            tokens.refreshToken ? this.seal(source, workspaceId, 'refresh', tokens.refreshToken) : null,
            tokens.expiresAt ?? null, this.now(), source, workspaceId,
        );
    }

    markInstallationBroken(source: QaapRelayedExternalTaskSourceId, workspaceId: string): void {
        this.connection().prepare('UPDATE integration_installations SET broken_at = ?, updated_at = ? WHERE source = ? AND workspace_id = ?')
            .run(this.now(), this.now(), source, workspaceId);
    }

    /** Uninstall or revocation: the installation and everything bound to the workspace go, in one transaction. */
    removeWorkspace(source: QaapRelayedExternalTaskSourceId, workspaceId: string): void {
        this.transaction(connection => {
            for (const table of ['integration_installations', 'integration_links', 'integration_repo_mappings', 'integration_open_tasks']) {
                connection.prepare(`DELETE FROM ${table} WHERE source = ? AND workspace_id = ?`).run(source, workspaceId);
            }
        });
    }

    // --- links -------------------------------------------------------------------------------------------------

    /**
     * Binds an external user to a Qaap account. An external user belongs to at most one account and an account to at
     * most one external user per workspace: re-linking to another account requires unlinking first (`already-linked`).
     */
    link(input: Omit<QaapExternalIntegrationLink, 'createdAt'>): QaapExternalIntegrationLink {
        return this.transaction(connection => {
            const existing = connection.prepare('SELECT * FROM integration_links WHERE source = ? AND workspace_id = ? AND external_user_id = ?')
                .get(input.source, input.workspaceId, input.externalUserId) as unknown as LinkRow | undefined;
            if (existing && Number(existing.github_id) !== input.owner.githubId) {
                throw new QaapExternalIntegrationStoreError('already-linked', 'That user is linked to another Qaap account');
            }
            connection.prepare('DELETE FROM integration_links WHERE source = ? AND workspace_id = ? AND github_id = ?')
                .run(input.source, input.workspaceId, input.owner.githubId);
            const createdAt = existing ? Number(existing.created_at) : this.now();
            connection.prepare(`
                INSERT INTO integration_links (source, workspace_id, external_user_id, external_name, login, github_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(input.source, input.workspaceId, input.externalUserId, input.externalName.slice(0, 200), input.owner.login, input.owner.githubId, createdAt);
            return { ...input, createdAt };
        });
    }

    findLink(source: QaapRelayedExternalTaskSourceId, workspaceId: string, externalUserId: string): QaapExternalIntegrationLink | undefined {
        const row = this.connection().prepare('SELECT * FROM integration_links WHERE source = ? AND workspace_id = ? AND external_user_id = ?')
            .get(source, workspaceId, externalUserId) as unknown as LinkRow | undefined;
        return row ? this.linkFromRow(row) : undefined;
    }

    listLinksFor(source: QaapRelayedExternalTaskSourceId, owner: QaapExternalIntegrationOwner): QaapExternalIntegrationLink[] {
        return (this.connection().prepare('SELECT * FROM integration_links WHERE source = ? AND github_id = ? ORDER BY created_at')
            .all(source, owner.githubId) as unknown as LinkRow[]).map(row => this.linkFromRow(row));
    }

    unlink(source: QaapRelayedExternalTaskSourceId, workspaceId: string, owner: QaapExternalIntegrationOwner): boolean {
        return this.transaction(connection => {
            const removed = Number(connection.prepare('DELETE FROM integration_links WHERE source = ? AND workspace_id = ? AND github_id = ?')
                .run(source, workspaceId, owner.githubId).changes) > 0;
            connection.prepare('DELETE FROM integration_open_tasks WHERE source = ? AND workspace_id = ? AND github_id = ?').run(source, workspaceId, owner.githubId);
            return removed;
        });
    }

    // --- repository defaults -------------------------------------------------------------------------------------

    setMapping(input: Omit<QaapExternalIntegrationRepoMapping, 'setAt'>): QaapExternalIntegrationRepoMapping {
        const setAt = this.now();
        this.connection().prepare(`
            INSERT INTO integration_repo_mappings (source, workspace_id, scope_kind, scope_id, scope_name, owner, repo, repository_id, set_by_login, set_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (source, workspace_id, scope_kind, scope_id) DO UPDATE SET
                scope_name = excluded.scope_name, owner = excluded.owner, repo = excluded.repo, repository_id = excluded.repository_id,
                set_by_login = excluded.set_by_login, set_at = excluded.set_at
        `).run(input.source, input.workspaceId, input.scopeKind, input.scopeId, input.scopeName.slice(0, 200), input.owner, input.repo,
            input.repositoryId, input.setByLogin, setAt);
        return { ...input, setAt };
    }

    findMapping(source: QaapRelayedExternalTaskSourceId, workspaceId: string, scopeKind: QaapExternalIntegrationScopeKind, scopeId: string): QaapExternalIntegrationRepoMapping | undefined {
        const row = this.connection().prepare('SELECT * FROM integration_repo_mappings WHERE source = ? AND workspace_id = ? AND scope_kind = ? AND scope_id = ?')
            .get(source, workspaceId, scopeKind, scopeId) as unknown as MappingRow | undefined;
        return row ? this.mappingFromRow(row) : undefined;
    }

    listMappings(source: QaapRelayedExternalTaskSourceId, workspaceId: string): QaapExternalIntegrationRepoMapping[] {
        return (this.connection().prepare('SELECT * FROM integration_repo_mappings WHERE source = ? AND workspace_id = ? ORDER BY scope_kind, scope_name')
            .all(source, workspaceId) as unknown as MappingRow[]).map(row => this.mappingFromRow(row));
    }

    removeMapping(source: QaapRelayedExternalTaskSourceId, workspaceId: string, scopeKind: QaapExternalIntegrationScopeKind, scopeId: string): boolean {
        return Number(this.connection().prepare('DELETE FROM integration_repo_mappings WHERE source = ? AND workspace_id = ? AND scope_kind = ? AND scope_id = ?')
            .run(source, workspaceId, scopeKind, scopeId).changes) > 0;
    }

    // --- deliveries ----------------------------------------------------------------------------------------------

    /** `true` the first time a delivery is seen (durable: a restart does not post the acknowledgement twice). */
    claimDelivery(source: QaapRelayedExternalTaskSourceId, deliveryId: string): boolean {
        const now = this.now();
        return this.transaction(connection => {
            connection.prepare('DELETE FROM integration_deliveries WHERE at < ?').run(now - QAAP_EXTERNAL_INTEGRATION_DELIVERY_TTL_MS);
            return Number(connection.prepare('INSERT OR IGNORE INTO integration_deliveries (source, delivery_id, at) VALUES (?, ?, ?)')
                .run(source, deliveryId, now).changes) > 0;
        });
    }

    // --- open tasks (handles) ------------------------------------------------------------------------------------

    openTask(input: Pick<QaapExternalIntegrationOpenTask, 'source' | 'workspaceId' | 'owner' | 'target' | 'repository' | 'subjectKey'>): QaapExternalIntegrationOpenTask {
        const now = this.now();
        const handle = randomBytes(24).toString('base64url');
        this.connection().prepare(`
            INSERT INTO integration_open_tasks
                (handle, source, workspace_id, login, github_id, target, repo_owner, repo_name, repository_id, subject_key,
                 conversation_id, published, replies, last_seq, keep_alive_at, created_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', 0, 0, NULL, ?, ?)
        `).run(handle, input.source, input.workspaceId, input.owner.login, input.owner.githubId, JSON.stringify(input.target),
            input.repository.owner, input.repository.repo, input.repository.repositoryId, input.subjectKey, now, now);
        return this.getOpenTask(handle)!;
    }

    getOpenTask(handle: string): QaapExternalIntegrationOpenTask | undefined {
        const row = this.connection().prepare('SELECT * FROM integration_open_tasks WHERE handle = ?').get(handle) as unknown as OpenTaskRow | undefined;
        return row ? this.openTaskFromRow(row) : undefined;
    }

    /** The newest open task of a subject for this account (a Linear `prompted` continues it). */
    findOpenTaskBySubject(source: QaapRelayedExternalTaskSourceId, subjectKey: string, owner: QaapExternalIntegrationOwner): QaapExternalIntegrationOpenTask | undefined {
        const row = this.connection().prepare(
            'SELECT * FROM integration_open_tasks WHERE source = ? AND subject_key = ? AND github_id = ? ORDER BY created_at DESC LIMIT 1',
        ).get(source, subjectKey, owner.githubId) as unknown as OpenTaskRow | undefined;
        return row ? this.openTaskFromRow(row) : undefined;
    }

    findOpenTaskByTarget(source: QaapRelayedExternalTaskSourceId, key: string, value: string): QaapExternalIntegrationOpenTask | undefined {
        const row = this.connection().prepare(
            'SELECT * FROM integration_open_tasks WHERE source = ? AND json_extract(target, ?) = ? ORDER BY created_at DESC LIMIT 1',
        ).get(source, `$.${key.replace(/[^A-Za-z0-9_]/g, '')}`, value) as unknown as OpenTaskRow | undefined;
        return row ? this.openTaskFromRow(row) : undefined;
    }

    /** Logins with at least one open handle (the relay polls only their running backends). */
    listOpenLogins(): string[] {
        this.pruneOpenTasks();
        return (this.connection().prepare('SELECT DISTINCT login FROM integration_open_tasks').all() as Array<{ login: string }>).map(row => row.login);
    }

    listOpenTasksFor(login: string): QaapExternalIntegrationOpenTask[] {
        return (this.connection().prepare('SELECT * FROM integration_open_tasks WHERE lower(login) = lower(?)').all(login) as unknown as OpenTaskRow[])
            .map(row => this.openTaskFromRow(row));
    }

    setConversation(handle: string, conversationId: string): void {
        this.connection().prepare('UPDATE integration_open_tasks SET conversation_id = ?, last_seen_at = ? WHERE handle = ?').run(conversationId, this.now(), handle);
    }

    /**
     * Reserves one reply for `key` (outbox sequence `seq`) in a single transaction, before posting: `false` when it was
     * posted already or the handle reached its reply cap. A post that then fails gives it back ({@link releaseReply}).
     * Recorded before the tenant is told to drop the entry, so a lost acknowledgement never posts it twice.
     */
    reserveReply(handle: string, key: string, seq: number): boolean {
        return this.transaction(connection => {
            const row = connection.prepare('SELECT published, replies, last_seq FROM integration_open_tasks WHERE handle = ?').get(handle) as
                Pick<OpenTaskRow, 'published' | 'replies' | 'last_seq'> | undefined;
            if (!row) {
                return false;
            }
            const published = this.parseKeys(row.published);
            if (published.includes(key) || Number(row.replies) >= QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE) {
                return false;
            }
            connection.prepare('UPDATE integration_open_tasks SET published = ?, replies = replies + 1, last_seq = MAX(last_seq, ?), last_seen_at = ? WHERE handle = ?')
                .run(JSON.stringify([...published, key].slice(-100)), seq, this.now(), handle);
            return true;
        });
    }

    releaseReply(handle: string, key: string): void {
        this.transaction(connection => {
            const row = connection.prepare('SELECT published FROM integration_open_tasks WHERE handle = ?').get(handle) as Pick<OpenTaskRow, 'published'> | undefined;
            if (!row) {
                return;
            }
            connection.prepare('UPDATE integration_open_tasks SET published = ?, replies = MAX(replies - 1, 0) WHERE handle = ?')
                .run(JSON.stringify(this.parseKeys(row.published).filter(candidate => candidate !== key)), handle);
        });
    }

    /** Counts a reply that has no outbox key (an acknowledgement, a refusal) against the handle's cap. */
    countReply(handle: string): boolean {
        return Number(this.connection().prepare(
            'UPDATE integration_open_tasks SET replies = replies + 1, last_seen_at = ? WHERE handle = ? AND replies < ?',
        ).run(this.now(), handle, QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE).changes) > 0;
    }

    touchKeepAlive(handle: string): void {
        this.connection().prepare('UPDATE integration_open_tasks SET keep_alive_at = ?, last_seen_at = ? WHERE handle = ?').run(this.now(), this.now(), handle);
    }

    closeTask(handle: string): void {
        this.connection().prepare('DELETE FROM integration_open_tasks WHERE handle = ?').run(handle);
    }

    // --- internals -------------------------------------------------------------------------------------------------

    protected pruneOpenTasks(): void {
        this.connection().prepare('DELETE FROM integration_open_tasks WHERE last_seen_at < ?').run(this.now() - QAAP_EXTERNAL_INTEGRATION_HANDLE_TTL_MS);
    }

    protected parseKeys(json: string): string[] {
        try {
            const parsed = JSON.parse(json);
            return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : [];
        } catch {
            return [];
        }
    }

    protected seal(source: string, workspaceId: string, field: string, plain: string): string {
        return this.cipher.encrypt(plain, QaapExternalIntegrationStore.aad(source, workspaceId, field));
    }

    protected assertSealingAvailable(): void {
        if (!this.canSeal()) {
            throw new QaapExternalIntegrationStoreError('sealing-unavailable', 'Tokens cannot be stored: QAAP_SECRETS_KEYS is not configured');
        }
    }

    protected installationFromRow(row: InstallationRow): QaapExternalIntegrationInstallation {
        return {
            source: row.source as QaapRelayedExternalTaskSourceId,
            workspaceId: row.workspace_id,
            workspaceName: row.workspace_name,
            appUserId: row.app_user_id,
            installedBy: { login: row.installed_by_login, githubId: Number(row.installed_by_github_id) },
            ...(row.expires_at ? { expiresAt: Number(row.expires_at) } : {}),
            ...(row.broken_at ? { brokenAt: Number(row.broken_at) } : {}),
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
        };
    }

    protected linkFromRow(row: LinkRow): QaapExternalIntegrationLink {
        return {
            source: row.source as QaapRelayedExternalTaskSourceId,
            workspaceId: row.workspace_id,
            externalUserId: row.external_user_id,
            externalName: row.external_name,
            owner: { login: row.login, githubId: Number(row.github_id) },
            createdAt: Number(row.created_at),
        };
    }

    protected mappingFromRow(row: MappingRow): QaapExternalIntegrationRepoMapping {
        return {
            source: row.source as QaapRelayedExternalTaskSourceId,
            workspaceId: row.workspace_id,
            scopeKind: row.scope_kind as QaapExternalIntegrationScopeKind,
            scopeId: row.scope_id,
            scopeName: row.scope_name,
            owner: row.owner,
            repo: row.repo,
            repositoryId: Number(row.repository_id),
            setByLogin: row.set_by_login,
            setAt: Number(row.set_at),
        };
    }

    protected openTaskFromRow(row: OpenTaskRow): QaapExternalIntegrationOpenTask {
        let target: Record<string, string> = {};
        try {
            target = JSON.parse(row.target);
        } catch {
            // A broken row has no target; the relay then cannot post and drops it.
        }
        return {
            handle: row.handle,
            source: row.source as QaapRelayedExternalTaskSourceId,
            workspaceId: row.workspace_id,
            owner: { login: row.login, githubId: Number(row.github_id) },
            target,
            repository: { owner: row.repo_owner, repo: row.repo_name, repositoryId: Number(row.repository_id) },
            subjectKey: row.subject_key,
            ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
            published: this.parseKeys(row.published),
            replies: Number(row.replies),
            lastSeq: Number(row.last_seq),
            ...(row.keep_alive_at ? { keepAliveAt: Number(row.keep_alive_at) } : {}),
            createdAt: Number(row.created_at),
            lastSeenAt: Number(row.last_seen_at),
        };
    }

    protected connection(): QaapSqliteConnection {
        if (!this.connections.isOpen(this.databasePath)) {
            fs.mkdirSync(path.dirname(this.databasePath), { recursive: true, mode: 0o700 });
        }
        const connection = this.connections.acquire(this.databasePath);
        if (!this.preparedConnections.has(connection)) {
            // Removing an installation must really overwrite its sealed tokens, not leave them in free pages.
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
}
