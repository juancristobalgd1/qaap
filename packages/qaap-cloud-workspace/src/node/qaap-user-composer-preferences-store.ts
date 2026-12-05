// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    mergeQaapUserComposerPreferences,
    sanitizeQaapUserComposerPreferences,
    type QaapUserComposerPreferences,
} from '@theia/qaap-shared-core/lib/common/qaap-user-composer-preferences';

const PREFERENCES_KEY = 'composer';

/**
 * The composer choices of each user (last harness, last model per harness), one SQLite namespace per login.
 * Only the sanitized shape is ever stored or returned.
 */
@injectable()
export class QaapUserComposerPreferencesStore {

    protected readonly sqliteStores = new Map<string, QaapSqliteStore>();

    get(userLogin: string | undefined): QaapUserComposerPreferences {
        try {
            return sanitizeQaapUserComposerPreferences(this.getSqliteStore(userLogin).get<unknown>(PREFERENCES_KEY));
        } catch (error) {
            console.warn('[qaap-user-preferences] read failed:', error instanceof Error ? error.message : String(error));
            return {};
        }
    }

    /** Merges `patch` (a new harness replaces the old one, models merge per harness) and returns the result. */
    update(userLogin: string | undefined, patch: unknown): QaapUserComposerPreferences {
        const store = this.getSqliteStore(userLogin);
        const next = mergeQaapUserComposerPreferences(this.get(userLogin), sanitizeQaapUserComposerPreferences(patch));
        store.set(PREFERENCES_KEY, next);
        return next;
    }

    protected resolveDatabasePath(): string {
        return resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'user-preferences.json'));
    }

    protected getSqliteStore(userLogin: string | undefined): QaapSqliteStore {
        const namespace = `user-preferences:${userLogin ?? ''}`;
        let store = this.sqliteStores.get(namespace);
        if (!store) {
            store = new QaapSqliteStore({ databasePath: this.resolveDatabasePath(), namespace });
            this.sqliteStores.set(namespace, store);
        }
        return store;
    }
}
