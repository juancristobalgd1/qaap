// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { buildQaapPublicPreviewShareUrl } from '../common/qaap-preview-share';
import type { QaapPreviewShareSummary } from '../common/qaap-cloud-api-types';

export interface QaapPreviewShareEntry {
    readonly token: string;
    readonly port: number;
    readonly repoKey?: string;
    readonly ownerLogin?: string;
    readonly createdAt: string;
    /** ISO expiry; a share is only served before this instant. Absent on legacy entries. */
    readonly expiresAt?: string;
}

const STORE_PATH = path.join(os.homedir(), '.qaap', 'preview-shares.json');
const SQLITE_PATH = resolveQaapSqlitePath(STORE_PATH);

/** Default public-share lifetime; override with QAAP_PREVIEW_SHARE_TTL_HOURS. */
const DEFAULT_SHARE_TTL_HOURS = 24;

function resolveShareTtlMs(): number {
    const raw = process.env.QAAP_PREVIEW_SHARE_TTL_HOURS?.trim();
    const hours = raw ? Number.parseFloat(raw) : NaN;
    const effective = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_SHARE_TTL_HOURS;
    return effective * 60 * 60_000;
}

/** True when the entry has expired (legacy entries without expiresAt are treated as createdAt + TTL). */
export function isPreviewShareExpired(entry: QaapPreviewShareEntry, nowMs: number, ttlMs: number): boolean {
    const expiry = entry.expiresAt
        ? Date.parse(entry.expiresAt)
        : Date.parse(entry.createdAt) + ttlMs;
    return Number.isFinite(expiry) && nowMs >= expiry;
}

@injectable()
export class QaapPreviewShareStore {

    protected sqliteStore: QaapSqliteStore | undefined;

    async create(port: number, repoKey: string | undefined, publicOrigin: string, ownerLogin?: string): Promise<QaapPreviewShareSummary> {
        const token = crypto.randomBytes(12).toString('base64url');
        const publicUrl = buildQaapPublicPreviewShareUrl(publicOrigin, token);
        const createdAt = new Date();
        const entry: QaapPreviewShareEntry = {
            token,
            port,
            repoKey,
            ...(ownerLogin ? { ownerLogin } : {}),
            createdAt: createdAt.toISOString(),
            expiresAt: new Date(createdAt.getTime() + resolveShareTtlMs()).toISOString(),
        };
        // Only write the new share and prune expired keys. Replaying a snapshot could undo a concurrent revocation.
        const expired = this.expiredTokens();
        this.getSqliteStore().applyBatch([[token, entry]], expired);
        return { token, port, publicUrl, createdAt: entry.createdAt };
    }

    async resolve(token: string): Promise<QaapPreviewShareEntry | undefined> {
        const entry = this.readEntry(token);
        if (!entry) {
            return undefined;
        }
        if (isPreviewShareExpired(entry, Date.now(), resolveShareTtlMs())) {
            this.getSqliteStore().delete(token);
            return undefined;
        }
        return entry;
    }

    /** Revoke a share. When ownerLogin is given, only revokes a share owned by that login. */
    async revoke(token: string, ownerLogin?: string): Promise<boolean> {
        const entry = this.readEntry(token);
        if (!entry) {
            return false;
        }
        if (ownerLogin !== undefined && entry.ownerLogin !== ownerLogin) {
            return false;
        }
        return this.getSqliteStore().delete(token);
    }

    protected expiredTokens(): string[] {
        const entries = this.read(store => store.list<QaapPreviewShareEntry>()) ?? [];
        const now = Date.now();
        const ttl = resolveShareTtlMs();
        return entries.filter(([, entry]) => isPreviewShareExpired(entry, now, ttl)).map(([token]) => token);
    }

    protected readEntry(token: string): QaapPreviewShareEntry | undefined {
        return this.read(store => store.get<QaapPreviewShareEntry>(token));
    }

    protected read<T>(operation: (store: QaapSqliteStore) => T): T | undefined {
        try {
            const store = this.getSqliteStore();
            try {
                store.migrateLegacy<QaapPreviewShareEntry>(raw => {
                    const parsed = JSON.parse(raw) as Record<string, QaapPreviewShareEntry>;
                    return Object.entries(parsed && typeof parsed === 'object' ? parsed : {});
                });
            } catch {
                // A malformed legacy file must not hide valid SQLite state.
            }
            return operation(store);
        } catch {
            return undefined;
        }
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: SQLITE_PATH,
            namespace: 'preview-shares',
            legacyPath: STORE_PATH,
        });
    }
}
