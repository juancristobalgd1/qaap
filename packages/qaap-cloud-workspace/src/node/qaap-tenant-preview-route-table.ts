// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    isQaapPreviewRouteId,
    qaapPreviewRouteMatchesTenant,
    type QaapPreviewRoute,
    type QaapPreviewRouteKind,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-route';

export interface QaapTenantPreviewRouteEntry {
    readonly tenantLogin: string;
    readonly recordedAt: number;
    readonly expiresAt: number;
}

/** Longest a route is remembered without being re-advertised (shares default to 24h). */
const DEFAULT_ROUTE_TTL_MS = 8 * 24 * 60 * 60_000;
/** New identifiers one tenant may register per window (refreshing a known one is not limited). */
export const QAAP_PREVIEW_ROUTE_NEW_PER_WINDOW = 60;
export const QAAP_PREVIEW_ROUTE_WINDOW_MS = 60_000;
/** Expired entries are swept from memory and SQLite at most this often, on a write. */
export const QAAP_PREVIEW_ROUTE_SWEEP_INTERVAL_MS = 10 * 60_000;
const STORE_PATH = path.join(os.homedir(), '.qaap', 'tenant-preview-routes.json');

/**
 * Control-plane map from public preview identifiers (isolated preview host ids, public share
 * tokens) to the tenant whose backend serves them.
 *
 * Entries are learnt only from responses of the tenant's own backend to that tenant's own
 * authenticated requests, so a route can only ever point at the backend that advertised it. The
 * first tenant to advertise an identifier keeps it until it expires (identifiers are unguessable,
 * so nobody can pre-register someone else's). Routing is not authorization: the tenant backend
 * still enforces the share token / preview capability on every request.
 *
 * Growth is bounded: a tenant registers at most {@link QAAP_PREVIEW_ROUTE_NEW_PER_WINDOW} new
 * identifiers per window, and writes sweep expired entries (not only reads of the same key).
 */
@injectable()
export class QaapTenantPreviewRouteTable {

    protected sqliteStore: QaapSqliteStore | undefined;
    protected readonly memory = new Map<string, QaapTenantPreviewRouteEntry>();
    /** When each tenant (lower-case) registered its recent new identifiers. */
    protected readonly newRouteTimes = new Map<string, number[]>();
    protected lastSweepAt: number | undefined;

    record(route: QaapPreviewRoute, tenantLogin: string, now: number = Date.now()): boolean {
        const tenant = tenantLogin.trim();
        if (!tenant || !isQaapPreviewRouteId(route.kind, route.id) || !qaapPreviewRouteMatchesTenant(route, tenant)) {
            return false;
        }
        const key = this.key(route.kind, route.id);
        const existing = this.read(key, now);
        if (existing && existing.tenantLogin.toLowerCase() !== tenant.toLowerCase()) {
            console.warn('[qaap-preview-route] refused to re-point a live route to another tenant', { kind: route.kind, tenant });
            return false;
        }
        if (!existing && !this.takeNewRouteSlot(tenant.toLowerCase(), now)) {
            console.warn('[qaap-preview-route] refused a new route: tenant over its rate limit', { kind: route.kind, tenant });
            return false;
        }
        this.sweepExpired(now);
        this.write(key, { tenantLogin: tenant, recordedAt: now, expiresAt: now + this.ttlMs() });
        return true;
    }

    /** Sliding window of new identifiers per tenant. */
    protected takeNewRouteSlot(tenant: string, now: number): boolean {
        const recent = (this.newRouteTimes.get(tenant) ?? []).filter(at => now - at < QAAP_PREVIEW_ROUTE_WINDOW_MS);
        if (recent.length >= QAAP_PREVIEW_ROUTE_NEW_PER_WINDOW) {
            this.newRouteTimes.set(tenant, recent);
            return false;
        }
        recent.push(now);
        this.newRouteTimes.set(tenant, recent);
        return true;
    }

    /** Drops expired entries from memory and SQLite, at most once per {@link QAAP_PREVIEW_ROUTE_SWEEP_INTERVAL_MS}. */
    protected sweepExpired(now: number): void {
        if (this.lastSweepAt !== undefined && now - this.lastSweepAt < QAAP_PREVIEW_ROUTE_SWEEP_INTERVAL_MS) {
            return;
        }
        this.lastSweepAt = now;
        for (const [key, entry] of [...this.memory]) {
            if (entry.expiresAt <= now) {
                this.memory.delete(key);
            }
        }
        for (const [tenant, times] of [...this.newRouteTimes]) {
            if (times.every(at => now - at >= QAAP_PREVIEW_ROUTE_WINDOW_MS)) {
                this.newRouteTimes.delete(tenant);
            }
        }
        try {
            const store = this.getSqliteStore();
            const expired = store.list<QaapTenantPreviewRouteEntry>()
                .filter(([, entry]) => typeof entry?.expiresAt !== 'number' || entry.expiresAt <= now)
                .map(([key]) => key);
            if (expired.length > 0) {
                store.applyBatch([], expired);
            }
        } catch (error) {
            console.warn('[qaap-preview-route] could not sweep expired routes', String(error));
        }
    }

    resolve(kind: QaapPreviewRouteKind, rawId: string, now: number = Date.now()): string | undefined {
        // Preview ids are DNS labels: hosts may arrive in any case.
        const id = kind === 'preview' ? rawId.toLowerCase() : rawId;
        if (!isQaapPreviewRouteId(kind, id)) {
            return undefined;
        }
        return this.read(this.key(kind, id), now)?.tenantLogin;
    }

    protected key(kind: QaapPreviewRouteKind, id: string): string {
        // Preview ids are DNS labels (case-insensitive); share tokens are case-sensitive.
        return `${kind}:${kind === 'preview' ? id.toLowerCase() : id}`;
    }

    protected read(key: string, now: number): QaapTenantPreviewRouteEntry | undefined {
        let entry = this.memory.get(key);
        if (!entry) {
            entry = this.persistentGet(key);
            if (entry) {
                this.memory.set(key, entry);
            }
        }
        if (entry && entry.expiresAt <= now) {
            this.memory.delete(key);
            this.persistentDelete(key);
            return undefined;
        }
        return entry;
    }

    protected write(key: string, entry: QaapTenantPreviewRouteEntry): void {
        this.memory.set(key, entry);
        try {
            this.getSqliteStore().set(key, entry);
        } catch (error) {
            // Routing keeps working from memory; only restarts lose the entry.
            console.warn('[qaap-preview-route] could not persist route', String(error));
        }
    }

    protected persistentGet(key: string): QaapTenantPreviewRouteEntry | undefined {
        try {
            return this.getSqliteStore().get<QaapTenantPreviewRouteEntry>(key);
        } catch {
            return undefined;
        }
    }

    protected persistentDelete(key: string): void {
        try {
            this.getSqliteStore().delete(key);
        } catch {
            // best effort
        }
    }

    protected ttlMs(): number {
        const hours = Number.parseFloat(process.env.QAAP_PREVIEW_SHARE_TTL_HOURS?.trim() ?? '');
        // Outlive the longest share the backends may create.
        return Number.isFinite(hours) && hours > 0 ? Math.max(DEFAULT_ROUTE_TTL_MS, hours * 60 * 60_000) : DEFAULT_ROUTE_TTL_MS;
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(STORE_PATH),
            namespace: 'tenant-preview-routes',
        });
    }
}
