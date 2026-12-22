// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    applyQaapGitPreferencesPatch,
    sanitizeQaapGitPreferences,
    type QaapGitPreferences,
    type QaapGitPreferencesPatch,
    type QaapGitWorktreeRetentionDays,
} from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';

/** One record per user; the key is fixed because the namespace already names the user. */
const PREFERENCES_KEY = 'preferences';
/** Lists the users that have stored preferences, so the worktree GC can map them to their worktrees. */
const INDEX_NAMESPACE = 'git-preferences-index';
const LOCAL_LOGIN_KEY = '__local__';

interface StoredLoginIndexEntry {
    readonly login?: string;
}

/**
 * Per-user Git preferences (`git-preferences:<login>`, `__local__` without a login), in the shared SQLite file.
 * Reads of one user never see another user's record. `read` throws when the store cannot be read; `get` falls back to
 * the defaults instead, so a broken store never blocks a git action.
 */
@injectable()
export class QaapGitPreferencesStore {

    protected readonly sqliteStores = new Map<string, QaapSqliteStore>();

    /** The user's preferences, or the defaults (`{}`) when the store cannot be read. */
    get(userLogin: string | undefined): QaapGitPreferences {
        try {
            return this.read(userLogin);
        } catch (error) {
            console.warn('[qaap-git-preferences] read failed:', error instanceof Error ? error.message : String(error));
            return {};
        }
    }

    /** The user's preferences; throws when the store cannot be read. */
    read(userLogin: string | undefined): QaapGitPreferences {
        return sanitizeQaapGitPreferences(this.getSqliteStore(userLogin).get<unknown>(PREFERENCES_KEY));
    }

    /** Applies a validated patch to the user's record and returns the result. */
    update(userLogin: string | undefined, patch: QaapGitPreferencesPatch): QaapGitPreferences {
        const store = this.getSqliteStore(userLogin);
        const next = applyQaapGitPreferencesPatch(sanitizeQaapGitPreferences(store.get<unknown>(PREFERENCES_KEY)), patch);
        store.set(PREFERENCES_KEY, next);
        const login = userLogin?.trim() || undefined;
        this.getIndexStore().set(loginKey(login), { login } satisfies StoredLoginIndexEntry);
        return next;
    }

    /**
     * Every user's worktree retention choice, for the worktree GC. Throws when the store cannot be read, so the GC can
     * skip deleting in that sweep instead of guessing.
     */
    worktreeRetentionEntries(): { readonly login: string | undefined; readonly days: QaapGitWorktreeRetentionDays }[] {
        const entries: { login: string | undefined; days: QaapGitWorktreeRetentionDays }[] = [];
        for (const [, index] of this.getIndexStore().list<StoredLoginIndexEntry>()) {
            const login = index?.login;
            const days = this.read(login).worktreeRetentionDays;
            if (days !== undefined) {
                entries.push({ login, days });
            }
        }
        return entries;
    }

    protected resolveDatabasePath(): string {
        return resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'git-preferences.json'));
    }

    protected getIndexStore(): QaapSqliteStore {
        return this.getStore(INDEX_NAMESPACE);
    }

    protected getSqliteStore(userLogin: string | undefined): QaapSqliteStore {
        return this.getStore(`git-preferences:${loginKey(userLogin?.trim() || undefined)}`);
    }

    protected getStore(namespace: string): QaapSqliteStore {
        let store = this.sqliteStores.get(namespace);
        if (!store) {
            store = new QaapSqliteStore({ databasePath: this.resolveDatabasePath(), namespace });
            this.sqliteStores.set(namespace, store);
        }
        return store;
    }
}

function loginKey(login: string | undefined): string {
    return login || LOCAL_LOGIN_KEY;
}
