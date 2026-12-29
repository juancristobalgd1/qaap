// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, postConstruct } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { resolveQaapReposRoot, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import type { QaapProjectSessionSummary, QaapProjectSessionUpsertRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { qaapProjectRemovalIdentity } from '../common/qaap-project-removal-identity';

const PERSIST_DEBOUNCE_MS = 100;

function resolveProjectSessionStorePath(): string {
    if (process.env.QAAP_PROJECT_SESSION_STORE_PATH?.trim()) {
        return process.env.QAAP_PROJECT_SESSION_STORE_PATH.trim();
    }
    const reposRoot = process.env.QAAP_REPOS_ROOT?.trim()
        || (process.env.NODE_ENV === 'production' ? '/workspace/repos' : path.join(os.homedir(), '.qaap', 'workspaces'));
    if (reposRoot.endsWith(`${path.sep}repos`)) {
        return path.join(path.dirname(reposRoot), '.qaap', 'project-sessions.json');
    }
    return path.join(os.homedir(), '.qaap', 'project-sessions.json');
}

/** Persisted per-user hub metrics keyed by `login` → repoKey → snapshot. */
interface PersistedProjectSessions {
    users: Array<[string, Array<[string, QaapProjectSessionSummary]>]>;
}

@injectable()
export class QaapProjectSessionStore {
    protected readonly byUser = new Map<string, Map<string, QaapProjectSessionSummary>>();
    protected readonly storePath = resolveProjectSessionStorePath();
    protected readonly sqlitePath = resolveQaapSqlitePath(this.storePath);
    /** Resolves path-keyed sessions (`ws:file:///…/users/<login>/<owner>/<repo>`) to their `github:` identity. */
    protected readonly reposRoot = resolveQaapReposRoot();
    protected sqliteStore: QaapSqliteStore | undefined;
    protected removalStore: QaapSqliteStore | undefined;
    /** `login\0repoKey` (lower-cased) of clones the user removed from the hub; see {@link markRepositoryRemoved}. */
    protected readonly removedRepositories = new Set<string>();
    protected readonly dirtyKeys = new Set<string>();
    protected readonly deletedKeys = new Set<string>();
    protected persistTimer: NodeJS.Timeout | undefined;
    protected loaded = false;

    @postConstruct()
    protected init(): void {
        this.loadFromDisk();
    }

    /**
     * Sessions of projects the user removed are never listed, whatever key they were recorded under; they
     * are dropped on the way (lazy migration of removals recorded before path-keyed sessions were deleted).
     */
    listForUser(login: string): QaapProjectSessionSummary[] {
        const map = this.byUser.get(login);
        if (!map) {
            return [];
        }
        if (this.hasRemovals(login)) {
            const removed = [...map.keys()].filter(repoKey => this.isRepositoryRemoved(login, repoKey));
            if (removed.length > 0) {
                for (const repoKey of removed) {
                    map.delete(repoKey);
                    this.markDeleted(login, repoKey);
                }
                if (map.size === 0) {
                    this.byUser.delete(login);
                }
                this.schedulePersist();
            }
        }
        return [...map.values()];
    }

    /**
     * Deletes every session of the project `repoKey` identifies: besides `github:owner/repo` (any case), the
     * hub also records the clone as `ws:file:///…` and `recent:file:///…`, and those list it again.
     */
    deleteForUser(login: string, repoKey: string): boolean {
        const map = this.byUser.get(login);
        if (!map) {
            return false;
        }
        const normalizedRepoKey = repoKey.toLowerCase();
        const identity = this.projectIdentity(login, repoKey);
        let deleted = false;
        for (const key of [...map.keys()]) {
            if (key.toLowerCase() === normalizedRepoKey || (identity && this.projectIdentity(login, key) === identity)) {
                map.delete(key);
                this.markDeleted(login, key);
                deleted = true;
            }
        }
        if (!deleted) {
            return false;
        }
        if (map.size === 0) {
            this.byUser.delete(login);
        }
        this.schedulePersist();
        return true;
    }

    /**
     * Remember that the user removed this repository's clone. Until an explicit import clears it, the
     * hub's background traffic for the old project (session upserts, implicit `/open`) must not bring
     * the project back or clone it again. Persisted so it survives a backend restart.
     */
    markRepositoryRemoved(login: string, repoKey: string): void {
        const key = this.removalKey(login, repoKey);
        if (!this.removedRepositories.has(key)) {
            this.removedRepositories.add(key);
            this.persistRepositoryRemoval(key, true);
        }
    }

    /** `repoKey` may be any key the hub uses for the clone (`github:`, `ws:`/`recent:` URI, `file:` URI or a path in it). */
    isRepositoryRemoved(login: string, repoKey: string): boolean {
        if (this.removedRepositories.has(this.removalKey(login, repoKey))) {
            return true;
        }
        const identity = this.projectIdentity(login, repoKey);
        return !!identity && this.removedRepositories.has(this.storageKey(login, identity));
    }

    /** `github:owner/repo` (lower-cased) of every project the user removed and has not imported again. */
    listRemovedRepositories(login: string): string[] {
        const prefix = this.storageKey(login, '');
        return [...this.removedRepositories]
            .filter(key => key.startsWith(prefix))
            .map(key => key.slice(prefix.length));
    }

    clearRepositoryRemoved(login: string, repoKey: string): boolean {
        const key = this.removalKey(login, repoKey);
        if (!this.removedRepositories.delete(key)) {
            return false;
        }
        this.persistRepositoryRemoval(key, false);
        return true;
    }

    upsertForUser(login: string, patch: QaapProjectSessionUpsertRequest): QaapProjectSessionSummary {
        let map = this.byUser.get(login);
        if (!map) {
            map = new Map();
            this.byUser.set(login, map);
        }
        const existing = map.get(patch.repoKey);
        const next: QaapProjectSessionSummary = {
            repoKey: patch.repoKey,
            branch: patch.branch ?? existing?.branch ?? 'main',
            tokens: patch.tokens ?? existing?.tokens,
            cost: patch.cost ?? existing?.cost,
            agentState: patch.agentState ?? existing?.agentState,
            lastTask: patch.lastTask ?? existing?.lastTask,
            lastActiveAt: new Date().toISOString(),
            previewUrl: patch.previewUrl ?? existing?.previewUrl,
            bootstrapPhase: patch.bootstrapPhase ?? existing?.bootstrapPhase,
        };
        map.set(patch.repoKey, next);
        this.markDirty(login, patch.repoKey);
        this.schedulePersist();
        return next;
    }

    protected loadFromDisk(): void {
        try {
            const store = this.getSqliteStore();
            try {
                store.migrateLegacy<QaapProjectSessionSummary>(raw => {
                    const parsed = JSON.parse(raw) as Partial<PersistedProjectSessions>;
                    const entries: Array<[string, QaapProjectSessionSummary]> = [];
                    for (const userEntry of parsed.users ?? []) {
                        if (!Array.isArray(userEntry) || userEntry.length !== 2 || typeof userEntry[0] !== 'string') {
                            continue;
                        }
                        for (const repoEntry of userEntry[1] ?? []) {
                            if (Array.isArray(repoEntry) && repoEntry.length === 2
                                && typeof repoEntry[0] === 'string'
                                && repoEntry[1]
                                && typeof repoEntry[1].repoKey === 'string') {
                                entries.push([this.storageKey(userEntry[0], repoEntry[0]), repoEntry[1] as QaapProjectSessionSummary]);
                            }
                        }
                    }
                    return entries;
                });
            } catch {
                // A malformed legacy file must not hide valid SQLite state.
            }
            for (const [key] of this.getRemovalStore().list<{ removedAt: string }>()) {
                this.removedRepositories.add(key);
            }
            for (const [key, session] of store.list<QaapProjectSessionSummary>()) {
                const separator = key.indexOf('\0');
                if (separator < 0) {
                    continue;
                }
                const login = key.slice(0, separator);
                const repoKey = key.slice(separator + 1);
                const repos = this.byUser.get(login) ?? new Map<string, QaapProjectSessionSummary>();
                repos.set(repoKey, session);
                this.byUser.set(login, repos);
            }
        } catch (err) {
            console.warn('[qaap] Could not read project session store:', err);
        }
        this.loaded = true;
    }

    protected schedulePersist(): void {
        if (!this.loaded) {
            return;
        }
        if (this.persistTimer !== undefined) {
            return;
        }
        this.persistTimer = setTimeout(() => {
            this.persistTimer = undefined;
            this.persistNow();
        }, PERSIST_DEBOUNCE_MS);
        this.persistTimer.unref?.();
    }

    protected markDirty(login: string, repoKey: string): void {
        const key = this.storageKey(login, repoKey);
        this.deletedKeys.delete(key);
        this.dirtyKeys.add(key);
    }

    protected markDeleted(login: string, repoKey: string): void {
        const key = this.storageKey(login, repoKey);
        this.dirtyKeys.delete(key);
        this.deletedKeys.add(key);
    }

    protected persistNow(): void {
        if (this.dirtyKeys.size === 0 && this.deletedKeys.size === 0) {
            return;
        }
        const dirty = [...this.dirtyKeys];
        const deleted = [...this.deletedKeys];
        this.dirtyKeys.clear();
        this.deletedKeys.clear();
        const upserts: Array<readonly [string, QaapProjectSessionSummary]> = [];
        const deletes: string[] = [...deleted];
        for (const key of dirty) {
            const separator = key.indexOf('\0');
            if (separator < 0) {
                continue;
            }
            const login = key.slice(0, separator);
            const repoKey = key.slice(separator + 1);
            const session = this.byUser.get(login)?.get(repoKey);
            if (session) {
                upserts.push([key, session]);
            } else {
                deletes.push(key);
            }
        }
        if (upserts.length === 0 && deletes.length === 0) {
            return;
        }
        try {
            this.getSqliteStore().applyBatch(upserts, deletes);
        } catch (err) {
            for (const [key] of upserts) {
                if (!this.deletedKeys.has(key)) {
                    this.dirtyKeys.add(key);
                }
            }
            for (const key of deletes) {
                if (!this.dirtyKeys.has(key)) {
                    this.deletedKeys.add(key);
                }
            }
            console.warn('[qaap] Could not persist project session store:', err);
        }
    }

    protected persistRepositoryRemoval(key: string, removed: boolean): void {
        if (!this.loaded) {
            return;
        }
        try {
            if (removed) {
                this.getRemovalStore().set(key, { removedAt: new Date().toISOString() });
            } else {
                this.getRemovalStore().delete(key);
            }
        } catch (err) {
            console.warn('[qaap] Could not persist removed repository:', err);
        }
    }

    protected hasRemovals(login: string): boolean {
        const prefix = this.storageKey(login, '');
        for (const key of this.removedRepositories) {
            if (key.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    }

    /** `github:owner/repo` (lower-cased) of a session key, resolving clone paths against the user's repos root. */
    protected projectIdentity(login: string, repoKey: string): string | undefined {
        return qaapProjectRemovalIdentity(repoKey, resolveUserReposRoot(this.reposRoot, login));
    }

    /** GitHub owner/repo names are case-insensitive, so removals match whatever case a client sends. */
    protected removalKey(login: string, repoKey: string): string {
        return this.storageKey(login, repoKey.toLowerCase());
    }

    protected storageKey(login: string, repoKey: string): string {
        return `${login}\0${repoKey}`;
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: this.sqlitePath,
            namespace: 'project-sessions',
            legacyPath: this.storePath,
        });
    }

    protected getRemovalStore(): QaapSqliteStore {
        return this.removalStore ??= new QaapSqliteStore({
            databasePath: this.sqlitePath,
            namespace: 'project-removals',
        });
    }
}
