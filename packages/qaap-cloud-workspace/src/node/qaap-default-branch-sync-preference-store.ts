// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type {
    QaapDefaultBranchSyncPreference,
    QaapDefaultBranchSyncPreferenceEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';

/** What is persisted per project (the key is the canonical project identity). */
interface StoredDefaultBranchSyncPreference {
    autoSync?: boolean;
    snoozedUntil?: number;
    cwd: string;
    label: string;
}

export interface QaapDefaultBranchSyncPreferencePatch {
    readonly autoSync?: boolean;
    /** Epoch ms until which the notice stays hidden; use {@link clearSnooze} to remove it. */
    readonly snoozedUntil?: number;
    readonly clearSnooze?: boolean;
    /** Removes the explicit per-project override. */
    readonly resetAutoSync?: boolean;
}

/** Reserved key of the per-user global switch; never a project row (it has no `cwd`, so `list` skips it). */
export const QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_KEY = '__all__';

interface StoredGlobalDefaultBranchSyncPreference {
    autoSyncAll: boolean;
}

/**
 * Per-user, per-project "keep the default branch up to date" choices, one SQLite namespace per login
 * (`default-branch-sync:<login>`, `__local__` without one). The key is the canonical project identity, so the
 * desktop clone, the prod clone and a task worktree of the same repository share one entry.
 */
@injectable()
export class QaapDefaultBranchSyncPreferenceStore {

    protected readonly sqliteStores = new Map<string, QaapSqliteStore>();

    get(userLogin: string | undefined, projectKey: string): QaapDefaultBranchSyncPreference {
        try {
            const stored = this.getSqliteStore(userLogin).get<StoredDefaultBranchSyncPreference>(projectKey);
            return this.toPreference(stored);
        } catch (error) {
            console.warn('[qaap-default-branch-sync] preference read failed:', error instanceof Error ? error.message : String(error));
            return {};
        }
    }

    /** Merges `patch` into the stored entry and returns the resulting preference. */
    update(userLogin: string | undefined, projectKey: string, project: { cwd: string; label: string },
        patch: QaapDefaultBranchSyncPreferencePatch): QaapDefaultBranchSyncPreference {
        const store = this.getSqliteStore(userLogin);
        const current = store.get<StoredDefaultBranchSyncPreference>(projectKey);
        const next: StoredDefaultBranchSyncPreference = { ...current, cwd: project.cwd, label: project.label };
        if (patch.resetAutoSync) {
            delete next.autoSync;
        } else if (typeof patch.autoSync === 'boolean') {
            next.autoSync = patch.autoSync;
        }
        if (patch.clearSnooze) {
            delete next.snoozedUntil;
        } else if (typeof patch.snoozedUntil === 'number' && Number.isFinite(patch.snoozedUntil)) {
            next.snoozedUntil = patch.snoozedUntil;
        }
        store.set(projectKey, next);
        return this.toPreference(next);
    }

    /** The global "Keep all projects up to date" switch; on when the user never set it. */
    getAutoSyncAll(userLogin: string | undefined): boolean {
        try {
            const stored = this.getSqliteStore(userLogin).get<StoredGlobalDefaultBranchSyncPreference>(QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_KEY);
            return typeof stored?.autoSyncAll === 'boolean' ? stored.autoSyncAll : true;
        } catch (error) {
            console.warn('[qaap-default-branch-sync] global preference read failed:', error instanceof Error ? error.message : String(error));
            return true;
        }
    }

    setAutoSyncAll(userLogin: string | undefined, autoSyncAll: boolean): boolean {
        this.getSqliteStore(userLogin).set(QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_KEY, { autoSyncAll } satisfies StoredGlobalDefaultBranchSyncPreference);
        return autoSyncAll;
    }

    list(userLogin: string | undefined): QaapDefaultBranchSyncPreferenceEntry[] {
        try {
            return this.getSqliteStore(userLogin).list<StoredDefaultBranchSyncPreference>()
                .filter(([projectKey, value]) => projectKey !== QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_KEY && !!value && typeof value.cwd === 'string')
                .map(([projectKey, value]) => ({ projectKey, label: value.label, cwd: value.cwd, ...this.toPreference(value) }))
                .sort((a, b) => a.label.localeCompare(b.label));
        } catch (error) {
            console.warn('[qaap-default-branch-sync] preference list failed:', error instanceof Error ? error.message : String(error));
            return [];
        }
    }

    protected toPreference(stored: StoredDefaultBranchSyncPreference | undefined): QaapDefaultBranchSyncPreference {
        return {
            ...(typeof stored?.autoSync === 'boolean' ? { autoSync: stored.autoSync } : {}),
            ...(typeof stored?.snoozedUntil === 'number' ? { snoozedUntil: stored.snoozedUntil } : {}),
        };
    }

    protected resolveDatabasePath(): string {
        return resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'default-branch-sync.json'));
    }

    protected getSqliteStore(userLogin: string | undefined): QaapSqliteStore {
        const namespace = `default-branch-sync:${userLogin?.trim() || '__local__'}`;
        let store = this.sqliteStores.get(namespace);
        if (!store) {
            store = new QaapSqliteStore({ databasePath: this.resolveDatabasePath(), namespace });
            this.sqliteStores.set(namespace, store);
        }
        return store;
    }
}
