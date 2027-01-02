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

    protected readonly storePath = STORE_PATH;
    protected readonly sqlitePath = resolveQaapSqlitePath(this.storePath);
    protected sqliteStore: QaapSqliteStore | undefined;
    protected legacyMigrated = false;
    protected readonly idByLookupKey = new Map<string, string>();

    async list(ownerLogin?: string): Promise<QaapCloudWorkspaceSummary[]> {
        const values = this.usesCustomStorage()
            ? Object.values(await this.readAll())
            : this.listEntries().map(([, row]) => row);
        const filtered = ownerLogin
            ? values.filter(w => w.ownerLogin === ownerLogin)
            : values;
        return filtered.sort((a, b) =>
            (b.lastOpenedAt ?? '').localeCompare(a.lastOpenedAt ?? ''));
    }

    async ensure(request: QaapCloudWorkspaceEnsureRequest, ownerLogin?: string): Promise<QaapCloudWorkspaceSummary> {
        if (this.usesCustomStorage()) {
            const all = await this.readAll();
            const existing = Object.values(all).find(w => w.repoKey === request.repoKey && w.ownerLogin === ownerLogin);
            const saved = this.buildEnsuredWorkspace(request, existing, ownerLogin);
            all[saved.id] = saved;
            await this.writeAll(all);
            return saved;
        }
        const store = this.ensureReadyStore();
        const next = store.withTransaction(() => {
            const existing = this.findEntryInTransaction(store, request.repoKey, ownerLogin)?.row;
            const updated = this.buildEnsuredWorkspace(request, existing, ownerLogin);
            store.set(updated.id, updated);
            return updated;
        });
        this.idByLookupKey.set(this.lookupKey(next.repoKey, next.ownerLogin), next.id);
        return next;
    }

    async ensureWithContainer(
        request: QaapCloudWorkspaceEnsureRequest,
        patch: Partial<Pick<QaapCloudWorkspaceSummary, 'containerRef' | 'status' | 'provider' | 'error'>>,
        ownerLogin?: string,
    ): Promise<QaapCloudWorkspaceSummary> {
        if (this.usesCustomStorage()) {
            const all = await this.readAll();
            const existing = Object.values(all).find(w => w.repoKey === request.repoKey && w.ownerLogin === ownerLogin);
            const saved = this.buildContainerWorkspace(request, patch, existing, ownerLogin);
            all[saved.id] = saved;
            await this.writeAll(all);
            return saved;
        }
        const store = this.ensureReadyStore();
        const updated = store.withTransaction(() => {
            const existing = this.findEntryInTransaction(store, request.repoKey, ownerLogin)?.row;
            const next = this.buildContainerWorkspace(request, patch, existing, ownerLogin);
            store.set(next.id, next);
            return next;
        });
        this.idByLookupKey.set(this.lookupKey(updated.repoKey, updated.ownerLogin), updated.id);
        return updated;
    }

    async updatePreviewPort(repoKey: string, port: number, ownerLogin?: string): Promise<boolean> {
        if (this.usesCustomStorage()) {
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
        const store = this.ensureReadyStore();
        return store.withTransaction(() => {
            const matched = this.findEntryInTransaction(store, repoKey, ownerLogin);
            if (!matched) {
                return false;
            }
            store.set(matched.id, {
                ...matched.row,
                previewPort: port,
                lastOpenedAt: new Date().toISOString(),
            });
            return true;
        });
    }

    protected buildEnsuredWorkspace(
        request: QaapCloudWorkspaceEnsureRequest,
        existing: QaapCloudWorkspaceSummary | undefined,
        ownerLogin?: string,
    ): QaapCloudWorkspaceSummary {
        if (existing) {
            return {
                ...existing,
                workspaceUri: request.workspaceUri ?? existing.workspaceUri,
                lastOpenedAt: new Date().toISOString(),
                status: 'ready',
            };
        }
        return {
            id: `cw_${crypto.randomBytes(8).toString('hex')}`,
            repoKey: request.repoKey,
            status: 'ready',
            provider: qaapCloudProviderMode(),
            workspaceUri: request.workspaceUri,
            lastOpenedAt: new Date().toISOString(),
            ...(ownerLogin ? { ownerLogin } : {}),
        };
    }

    protected buildContainerWorkspace(
        request: QaapCloudWorkspaceEnsureRequest,
        patch: Partial<Pick<QaapCloudWorkspaceSummary, 'containerRef' | 'status' | 'provider' | 'error'>>,
        existing: QaapCloudWorkspaceSummary | undefined,
        ownerLogin?: string,
    ): QaapCloudWorkspaceSummary {
        const base: QaapCloudWorkspaceSummary = existing ?? {
            id: `cw_${crypto.randomBytes(8).toString('hex')}`,
            repoKey: request.repoKey,
            status: 'provisioning',
            provider: qaapCloudProviderMode(),
            workspaceUri: request.workspaceUri,
            lastOpenedAt: new Date().toISOString(),
            ...(ownerLogin ? { ownerLogin } : {}),
        };
        return {
            ...base,
            workspaceUri: request.workspaceUri ?? base.workspaceUri,
            lastOpenedAt: new Date().toISOString(),
            ...patch,
        };
    }

    protected lookupKey(repoKey: string, ownerLogin?: string): string {
        return ownerLogin === undefined
            ? `u:${repoKey}`
            : `${ownerLogin.length}:${ownerLogin}:${repoKey}`;
    }

    protected findEntryInTransaction(
        store: QaapSqliteStore,
        repoKey: string,
        ownerLogin?: string,
    ): { id: string; row: QaapCloudWorkspaceSummary } | undefined {
        const cacheKey = this.lookupKey(repoKey, ownerLogin);
        const cachedId = this.idByLookupKey.get(cacheKey);
        if (cachedId !== undefined) {
            const candidate = store.get<QaapCloudWorkspaceSummary>(cachedId);
            if (candidate && candidate.repoKey === repoKey && candidate.ownerLogin === ownerLogin) {
                return { id: cachedId, row: candidate };
            }
            this.idByLookupKey.delete(cacheKey);
        }
        let matched: { id: string; row: QaapCloudWorkspaceSummary } | undefined;
        for (const [id, row] of store.list<QaapCloudWorkspaceSummary>()) {
            const rowKey = this.lookupKey(row.repoKey, row.ownerLogin);
            if (!this.idByLookupKey.has(rowKey)) {
                this.idByLookupKey.set(rowKey, id);
            }
            if (!matched && row.repoKey === repoKey && row.ownerLogin === ownerLogin) {
                matched = { id, row };
            }
        }
        return matched;
    }

    protected listEntries(): Array<readonly [string, QaapCloudWorkspaceSummary]> {
        try {
            return this.ensureReadyStore().list<QaapCloudWorkspaceSummary>();
        } catch {
            return [];
        }
    }

    protected usesCustomStorage(): boolean {
        return this.readAll !== QaapCloudWorkspaceStore.prototype['readAll']
            || this.writeAll !== QaapCloudWorkspaceStore.prototype['writeAll'];
    }

    protected ensureReadyStore(): QaapSqliteStore {
        const store = this.getSqliteStore();
        if (!this.legacyMigrated) {
            try {
                store.migrateLegacy<QaapCloudWorkspaceSummary>(raw => {
                    const parsed = JSON.parse(raw) as Record<string, QaapCloudWorkspaceSummary>;
                    return Object.entries(parsed && typeof parsed === 'object' ? parsed : {});
                });
                this.legacyMigrated = true;
            } catch {
                // A malformed legacy file must not hide valid SQLite state; a transient failure is retried on the next call.
            }
        }
        return store;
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
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: this.sqlitePath,
            namespace: 'cloud-workspaces',
            legacyPath: this.storePath,
        });
    }
}
