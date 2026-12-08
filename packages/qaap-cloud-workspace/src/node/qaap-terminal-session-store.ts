// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type {
    QaapTerminalSessionRecord,
    QaapTerminalSessionsUpsertRequest,
} from '../common/qaap-cloud-api-types';

const STORE_PATH = path.join(os.homedir(), '.qaap', 'terminal-sessions.json');
const SQLITE_PATH = resolveQaapSqlitePath(STORE_PATH);

type QaapTerminalSessionRow = { updatedAt: string; terminals: QaapTerminalSessionRecord[]; ownerLogin?: string };

@injectable()
export class QaapTerminalSessionStore {

    protected sqliteStore: QaapSqliteStore | undefined;
    protected legacyMigrated = false;

    async get(workspaceKey: string, ownerLogin?: string): Promise<QaapTerminalSessionRecord[]> {
        const key = this.storageKey(workspaceKey, ownerLogin);
        if (this.usesCustomStorage()) {
            const all = await this.readAll();
            const entry = all[key];
            if (!entry || (ownerLogin && entry.ownerLogin !== ownerLogin)) {
                return [];
            }
            return entry.terminals ?? [];
        }
        try {
            const entry = this.ensureReadyStore().get<QaapTerminalSessionRow>(key);
            if (!entry || (ownerLogin && entry.ownerLogin !== ownerLogin)) {
                return [];
            }
            return entry.terminals ?? [];
        } catch {
            return [];
        }
    }

    async upsert(request: QaapTerminalSessionsUpsertRequest, ownerLogin?: string): Promise<void> {
        const key = this.storageKey(request.workspaceKey, ownerLogin);
        const row: QaapTerminalSessionRow = {
            updatedAt: new Date().toISOString(),
            terminals: request.terminals,
            ...(ownerLogin ? { ownerLogin } : {}),
        };
        if (this.usesCustomStorage()) {
            const all = await this.readAll();
            all[key] = row;
            await this.writeAll(all);
            return;
        }
        this.ensureReadyStore().set(key, row);
    }

    /** Deletes the owner's terminal sessions whose workspace key `matches` selects; resolves how many went. */
    async deleteWorkspaces(ownerLogin: string, matches: (workspaceKey: string) => boolean): Promise<number> {
        const prefix = this.storageKey('', ownerLogin);
        if (this.usesCustomStorage()) {
            const all = await this.readAll();
            const doomed = Object.keys(all).filter(key => key.startsWith(prefix) && matches(key.slice(prefix.length)));
            if (doomed.length > 0) {
                doomed.forEach(key => delete all[key]);
                await this.writeAll(all);
            }
            return doomed.length;
        }
        const store = this.ensureReadyStore();
        const doomed: string[] = [];
        for (const [key] of store.list<QaapTerminalSessionRow>()) {
            if (key.startsWith(prefix) && matches(key.slice(prefix.length))) {
                doomed.push(key);
            }
        }
        if (doomed.length > 0) {
            store.applyBatch([], doomed);
        }
        return doomed.length;
    }

    protected storageKey(workspaceKey: string, ownerLogin?: string): string {
        const owner = ownerLogin?.trim().toLowerCase();
        return owner ? `user:${encodeURIComponent(owner)}:${workspaceKey}` : workspaceKey;
    }

    protected usesCustomStorage(): boolean {
        return this.readAll !== QaapTerminalSessionStore.prototype['readAll']
            || this.writeAll !== QaapTerminalSessionStore.prototype['writeAll'];
    }

    protected async readAll(): Promise<Record<string, QaapTerminalSessionRow>> {
        try {
            return Object.fromEntries(this.ensureReadyStore().list<QaapTerminalSessionRow>());
        } catch {
            return {};
        }
    }

    protected async writeAll(data: Record<string, QaapTerminalSessionRow>): Promise<void> {
        this.ensureReadyStore().replace(Object.entries(data));
    }

    protected ensureReadyStore(): QaapSqliteStore {
        const store = this.getSqliteStore();
        if (!this.legacyMigrated) {
            this.legacyMigrated = true;
            try {
                store.migrateLegacy<QaapTerminalSessionRow>(raw => {
                    const parsed = JSON.parse(raw) as Record<string, QaapTerminalSessionRow>;
                    return Object.entries(parsed && typeof parsed === 'object' ? parsed : {});
                });
            } catch {
                // A malformed legacy file must not hide valid SQLite state.
            }
        }
        return store;
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: SQLITE_PATH,
            namespace: 'terminal-sessions',
            legacyPath: STORE_PATH,
        });
    }
}
