// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type {
    QaapCloudWorkspaceEnsureRequest,
    QaapCloudWorkspaceSummary,
} from '../common/qaap-cloud-api-types';

const STORE_PATH = path.join(os.homedir(), '.qaap', 'cloud-workspaces.json');
const SQLITE_PATH = resolveQaapSqlitePath(STORE_PATH);

export function qaapCloudProviderMode(): QaapCloudWorkspaceSummary['provider'] {
    const mode = process.env.QAAP_CLOUD_MODE?.trim() || 'local';
    if (mode === 'docker') {
        return 'docker';
    }
    if (mode === 'remote') {
        return 'remote';
    }
    return 'local-sandbox';
}

@injectable()
export class QaapCloudWorkspaceStore {

    protected static readonly CACHE_TTL_MS = 5_000;
    protected sqliteStore: QaapSqliteStore | undefined;
    protected legacyMigrated = false;
    protected cachedRows: Map<string, QaapCloudWorkspaceSummary> | undefined;
    protected cacheLoadedAt = 0;

    async list(ownerLogin?: string): Promise<QaapCloudWorkspaceSummary[]> {
        if (this.usesDefaultPersistence()) {
            const rows = this.loadCachedRows();
            const filtered: QaapCloudWorkspaceSummary[] = [];
            for (const row of rows.values()) {
                if (!ownerLogin || row.ownerLogin === ownerLogin) {
                    filtered.push({ ...row });
                }
            }
            return filtered.sort((a, b) =>
                (b.lastOpenedAt ?? '').localeCompare(a.lastOpenedAt ?? ''));
        }
        const all = await this.readAll();
        const values = Object.values(all);
        const filtered = ownerLogin
            ? values.filter(w => w.ownerLogin === ownerLogin)
            : values;
        return filtered.sort((a, b) =>
            (b.lastOpenedAt ?? '').localeCompare(a.lastOpenedAt ?? ''));
    }

    async ensure(request: QaapCloudWorkspaceEnsureRequest, ownerLogin?: string): Promise<QaapCloudWorkspaceSummary> {
        if (this.usesDefaultPersistence()) {
            const rows = this.loadCachedRows();
            const existing = this.findCachedRow(rows, request.repoKey, ownerLogin);
            if (existing) {
                const updated: QaapCloudWorkspaceSummary = {
                    ...existing,
                    workspaceUri: request.workspaceUri ?? existing.workspaceUri,
                    lastOpenedAt: new Date().toISOString(),
                    status: 'ready',
                };
                this.writeSingleRow(updated);
                return { ...updated };
            }
            const row: QaapCloudWorkspaceSummary = {
                id: `cw_${crypto.randomBytes(8).toString('hex')}`,
                repoKey: request.repoKey,
                status: 'ready',
                provider: qaapCloudProviderMode(),
                workspaceUri: request.workspaceUri,
                lastOpenedAt: new Date().toISOString(),
                ...(ownerLogin ? { ownerLogin } : {}),
            };
            this.writeSingleRow(row);
            return { ...row };
        }
        const all = await this.readAll();
        const existing = Object.values(all).find(w => w.repoKey === request.repoKey && w.ownerLogin === ownerLogin);
        if (existing) {
            const updated: QaapCloudWorkspaceSummary = {
                ...existing,
                workspaceUri: request.workspaceUri ?? existing.workspaceUri,
                lastOpenedAt: new Date().toISOString(),
                status: 'ready',
            };
            all[existing.id] = updated;
            await this.writeAll(all);
            return updated;
        }
        const row: QaapCloudWorkspaceSummary = {
            id: `cw_${crypto.randomBytes(8).toString('hex')}`,
            repoKey: request.repoKey,
            status: 'ready',
            provider: qaapCloudProviderMode(),
            workspaceUri: request.workspaceUri,
            lastOpenedAt: new Date().toISOString(),
            ...(ownerLogin ? { ownerLogin } : {}),
        };
        all[row.id] = row;
        await this.writeAll(all);
        return row;
    }

    async ensureWithContainer(
        request: QaapCloudWorkspaceEnsureRequest,
        patch: Partial<Pick<QaapCloudWorkspaceSummary, 'containerRef' | 'status' | 'provider' | 'error'>>,
        ownerLogin?: string,
    ): Promise<QaapCloudWorkspaceSummary> {
        if (this.usesDefaultPersistence()) {
            const rows = this.loadCachedRows();
            const existing = this.findCachedRow(rows, request.repoKey, ownerLogin);
            const base: QaapCloudWorkspaceSummary = existing ?? {
                id: `cw_${crypto.randomBytes(8).toString('hex')}`,
                repoKey: request.repoKey,
                status: 'provisioning',
                provider: qaapCloudProviderMode(),
                workspaceUri: request.workspaceUri,
                lastOpenedAt: new Date().toISOString(),
                ...(ownerLogin ? { ownerLogin } : {}),
            };
            const updated: QaapCloudWorkspaceSummary = {
                ...base,
                workspaceUri: request.workspaceUri ?? base.workspaceUri,
                lastOpenedAt: new Date().toISOString(),
                ...patch,
            };
            this.writeSingleRow(updated);
            return { ...updated };
        }
        const all = await this.readAll();
        const existing = Object.values(all).find(w => w.repoKey === request.repoKey && w.ownerLogin === ownerLogin);
        const base: QaapCloudWorkspaceSummary = existing ?? {
            id: `cw_${crypto.randomBytes(8).toString('hex')}`,
            repoKey: request.repoKey,
            status: 'provisioning',
            provider: qaapCloudProviderMode(),
            workspaceUri: request.workspaceUri,
            lastOpenedAt: new Date().toISOString(),
            ...(ownerLogin ? { ownerLogin } : {}),
        };
        const updated: QaapCloudWorkspaceSummary = {
            ...base,
            workspaceUri: request.workspaceUri ?? base.workspaceUri,
            lastOpenedAt: new Date().toISOString(),
            ...patch,
        };
        all[updated.id] = updated;
        await this.writeAll(all);
        return updated;
    }

    async updatePreviewPort(repoKey: string, port: number, ownerLogin?: string): Promise<boolean> {
        if (this.usesDefaultPersistence()) {
            const rows = this.loadCachedRows();
            const existing = this.findCachedRow(rows, repoKey, ownerLogin);
            if (!existing) {
                return false;
            }
            const updated: QaapCloudWorkspaceSummary = {
                ...existing,
                previewPort: port,
                lastOpenedAt: new Date().toISOString(),
            };
            this.writeSingleRow(updated);
            return true;
        }
        const all = await this.readAll();
        for (const [id, row] of Object.entries(all)) {
            if (row.repoKey === repoKey && row.ownerLogin === ownerLogin) {
                all[id] = { ...row, previewPort: port, lastOpenedAt: new Date().toISOString() };
                await this.writeAll(all);
                return true;
            }
        }
        return false;
    }

    protected usesDefaultPersistence(): boolean {
        return this.readAll === QaapCloudWorkspaceStore.prototype.readAll
            && this.writeAll === QaapCloudWorkspaceStore.prototype.writeAll;
    }

    protected ensureReadyStore(): QaapSqliteStore {
        const store = this.getSqliteStore();
        if (!this.legacyMigrated) {
            this.legacyMigrated = true;
            try {
                store.migrateLegacy<QaapCloudWorkspaceSummary>(raw => {
                    const parsed = JSON.parse(raw) as Record<string, QaapCloudWorkspaceSummary>;
                    return Object.entries(parsed && typeof parsed === 'object' ? parsed : {});
                });
            } catch {
                // A malformed legacy file must not hide valid SQLite state.
            }
        }
        return store;
    }

    protected loadCachedRows(nowMs = Date.now()): Map<string, QaapCloudWorkspaceSummary> {
        if (this.cachedRows && nowMs - this.cacheLoadedAt < QaapCloudWorkspaceStore.CACHE_TTL_MS) {
            return this.cachedRows;
        }
        const rows = new Map<string, QaapCloudWorkspaceSummary>();
        try {
            for (const [id, row] of this.ensureReadyStore().list<QaapCloudWorkspaceSummary>()) {
                rows.set(id, row);
            }
        } catch {
            // Preserve existing cache on transient read failure, or return empty map on cold failure.
            if (this.cachedRows) {
                return this.cachedRows;
            }
        }
        this.cachedRows = rows;
        this.cacheLoadedAt = nowMs;
        return rows;
    }

    protected findCachedRow(
        rows: ReadonlyMap<string, QaapCloudWorkspaceSummary>,
        repoKey: string,
        ownerLogin: string | undefined,
    ): QaapCloudWorkspaceSummary | undefined {
        for (const row of rows.values()) {
            if (row.repoKey === repoKey && row.ownerLogin === ownerLogin) {
                return row;
            }
        }
        return undefined;
    }

    protected writeSingleRow(row: QaapCloudWorkspaceSummary): void {
        this.ensureReadyStore().set(row.id, row);
        if (this.cachedRows) {
            this.cachedRows.set(row.id, { ...row });
        }
    }

    protected async readAll(): Promise<Record<string, QaapCloudWorkspaceSummary>> {
        try {
            return Object.fromEntries(this.ensureReadyStore().list<QaapCloudWorkspaceSummary>());
        } catch {
            return {};
        }
    }

    protected async writeAll(data: Record<string, QaapCloudWorkspaceSummary>): Promise<void> {
        this.ensureReadyStore().replace(Object.entries(data));
        this.cachedRows = new Map(Object.entries(data));
        this.cacheLoadedAt = Date.now();
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: SQLITE_PATH,
            namespace: 'cloud-workspaces',
            legacyPath: STORE_PATH,
        });
    }
}
