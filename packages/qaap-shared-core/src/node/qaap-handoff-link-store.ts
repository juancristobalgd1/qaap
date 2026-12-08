// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as crypto from 'crypto';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS,
    QAAP_HANDOFF_LINK_INTERVAL_SECONDS,
    QAAP_HANDOFF_LINK_TOKEN_PREFIX,
    QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN,
    QAAP_HANDOFF_USER_CODE_ALPHABET,
    normalizeQaapHandoffUserCode,
    sanitizeQaapHandoffDeviceName,
    type QaapHandoffDeviceSummary,
    type QaapHandoffLinkTokenError,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { resolveQaapAuthStorePath } from './qaap-github-session-store';

/** A desktop waiting for its user to approve the code. Keyed by the SHA-256 of the device code; the code itself is never stored. */
export interface QaapHandoffPendingLink {
    readonly id: string;
    readonly userCode: string;
    readonly deviceName: string;
    readonly createdAt: number;
    readonly expiresAt: number;
    /** Seconds; grows by 5 on every `slow_down` (RFC 8628 §3.5). */
    readonly interval: number;
    readonly lastPolledAt?: number;
    readonly status: 'pending' | 'approved' | 'denied';
    /** Set on approval: the login the token will act for. */
    readonly login?: string;
    readonly decidedAt?: number;
}

/** A linked device. Keyed by the SHA-256 of its token; the token itself is never stored. */
export interface QaapHandoffLinkRecord {
    readonly id: string;
    readonly login: string;
    readonly deviceName: string;
    readonly createdAt: number;
    readonly lastUsedAt?: number;
    readonly scope: 'handoff';
}

export interface QaapHandoffLinkStarted {
    /** Id of the pending link, for the audit log only. */
    readonly id: string;
    readonly deviceCode: string;
    readonly userCode: string;
    readonly expiresIn: number;
    readonly interval: number;
}

export type QaapHandoffLinkPollOutcome =
    | { readonly kind: 'token'; readonly token: string; readonly record: QaapHandoffLinkRecord }
    | { readonly kind: 'error'; readonly error: QaapHandoffLinkTokenError };

export type QaapHandoffLinkDecision = 'ok' | 'not-found' | 'already-decided' | 'device-limit';

const LAST_USED_WRITE_INTERVAL_MS = 60_000;

/**
 * Pending link codes and issued link tokens of the desktop ↔ cloud handoff (`doc/qaap-cloud-handoff.md`).
 * Lives in the auth SQLite database next to the GitHub sessions and the personal API tokens, on the control plane.
 *
 * - The device code (32 random bytes) and the link token (`qaap_lnk_` + 32 random bytes) are stored only as SHA-256.
 * - A pending code expires after 10 minutes, is single-use (deleted when the token is issued, denied or expired) and
 *   can be polled at most once per `interval` seconds.
 * - At most {@link QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN} active links per login, checked on approval and again on issue.
 */
@injectable()
export class QaapHandoffLinkStore {

    protected pendingStore: QaapSqliteStore | undefined;
    protected linkStore: QaapSqliteStore | undefined;

    start(rawDeviceName: unknown, now = Date.now()): QaapHandoffLinkStarted {
        const deviceCode = crypto.randomBytes(32).toString('base64url');
        const userCode = this.newUserCode(now);
        const record: QaapHandoffPendingLink = {
            id: crypto.randomUUID(),
            userCode,
            deviceName: sanitizeQaapHandoffDeviceName(rawDeviceName),
            createdAt: now,
            expiresAt: now + QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS * 1000,
            interval: QAAP_HANDOFF_LINK_INTERVAL_SECONDS,
            status: 'pending',
        };
        this.getPendingStore().set(this.hash(deviceCode), record);
        return { id: record.id, deviceCode, userCode, expiresIn: QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS, interval: QAAP_HANDOFF_LINK_INTERVAL_SECONDS };
    }

    /** The live pending link for a code the user typed, for the approval page. */
    findPending(rawUserCode: unknown, now = Date.now()): QaapHandoffPendingLink | undefined {
        return this.findPendingEntry(rawUserCode, now)?.[1];
    }

    approve(rawUserCode: unknown, login: string, now = Date.now()): QaapHandoffLinkDecision {
        const entry = this.findPendingEntry(rawUserCode, now);
        if (!entry) {
            return 'not-found';
        }
        const [key, record] = entry;
        if (record.status !== 'pending') {
            return 'already-decided';
        }
        if (this.countActive(login) >= QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN) {
            return 'device-limit';
        }
        this.getPendingStore().set<QaapHandoffPendingLink>(key, { ...record, status: 'approved', login, decidedAt: now });
        return 'ok';
    }

    deny(rawUserCode: unknown, login: string, now = Date.now()): QaapHandoffLinkDecision {
        const entry = this.findPendingEntry(rawUserCode, now);
        if (!entry) {
            return 'not-found';
        }
        const [key, record] = entry;
        if (record.status !== 'pending') {
            return 'already-decided';
        }
        this.getPendingStore().set<QaapHandoffPendingLink>(key, { ...record, status: 'denied', login, decidedAt: now });
        return 'ok';
    }

    /** One poll of the token endpoint (RFC 8628 §3.4/3.5). The token is returned exactly once. */
    poll(rawDeviceCode: unknown, now = Date.now()): QaapHandoffLinkPollOutcome {
        if (typeof rawDeviceCode !== 'string' || rawDeviceCode.length === 0 || rawDeviceCode.length > 128) {
            return { kind: 'error', error: 'expired_token' };
        }
        const key = this.hash(rawDeviceCode);
        const store = this.getPendingStore();
        const record = store.get<QaapHandoffPendingLink>(key);
        // Unknown and already consumed codes read as expired: the desktop starts over, and nothing tells them apart.
        if (!record) {
            return { kind: 'error', error: 'expired_token' };
        }
        if (record.expiresAt <= now) {
            store.delete(key);
            return { kind: 'error', error: 'expired_token' };
        }
        if (record.lastPolledAt !== undefined && now - record.lastPolledAt < record.interval * 1000) {
            store.set<QaapHandoffPendingLink>(key, { ...record, interval: record.interval + 5, lastPolledAt: now });
            return { kind: 'error', error: 'slow_down' };
        }
        if (record.status === 'denied') {
            store.delete(key);
            return { kind: 'error', error: 'access_denied' };
        }
        if (record.status === 'pending' || !record.login) {
            store.set<QaapHandoffPendingLink>(key, { ...record, lastPolledAt: now });
            return { kind: 'error', error: 'authorization_pending' };
        }
        // Single use: the code is gone before the token leaves this method.
        store.delete(key);
        if (this.countActive(record.login) >= QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN) {
            return { kind: 'error', error: 'access_denied' };
        }
        const issued = this.issue(record.login, record.deviceName, now);
        return { kind: 'token', ...issued };
    }

    /** Resolves a presented link token, refreshing its last use (at most once a minute). */
    resolveToken(token: string | undefined, now = Date.now()): QaapHandoffLinkRecord | undefined {
        if (!token?.startsWith(QAAP_HANDOFF_LINK_TOKEN_PREFIX) || token.length > 200) {
            return undefined;
        }
        const key = this.hash(token);
        const record = this.getLinkStore().get<QaapHandoffLinkRecord>(key);
        if (!record) {
            return undefined;
        }
        if (record.lastUsedAt === undefined || now - record.lastUsedAt >= LAST_USED_WRITE_INTERVAL_MS) {
            const updated: QaapHandoffLinkRecord = { ...record, lastUsedAt: now };
            this.getLinkStore().set(key, updated);
            return updated;
        }
        return record;
    }

    /** The desktop unlinks itself. */
    revokeToken(token: string): QaapHandoffLinkRecord | undefined {
        const record = this.resolveToken(token);
        if (record) {
            this.getLinkStore().delete(this.hash(token));
        }
        return record;
    }

    list(login: string): QaapHandoffDeviceSummary[] {
        return this.ownedEntries(login)
            .map(([, record]) => this.summarize(record))
            .sort((left, right) => right.createdAt - left.createdAt);
    }

    /** Revokes one of the owner's links; false when the id does not belong to them. */
    revoke(login: string, id: string): boolean {
        const entry = this.ownedEntries(login).find(([, record]) => record.id === id);
        return !!entry && this.getLinkStore().delete(entry[0]);
    }

    countActive(login: string): number {
        return this.ownedEntries(login).length;
    }

    protected issue(login: string, deviceName: string, now: number): { token: string; record: QaapHandoffLinkRecord } {
        const token = `${QAAP_HANDOFF_LINK_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
        const record: QaapHandoffLinkRecord = { id: crypto.randomUUID(), login, deviceName, createdAt: now, scope: 'handoff' };
        this.getLinkStore().set(this.hash(token), record);
        return { token, record };
    }

    protected findPendingEntry(rawUserCode: unknown, now: number): readonly [string, QaapHandoffPendingLink] | undefined {
        const userCode = normalizeQaapHandoffUserCode(rawUserCode);
        if (!userCode) {
            return undefined;
        }
        return this.prunePending(now).find(([, record]) => record.userCode === userCode);
    }

    /** Deletes expired pending links and returns the live ones. */
    protected prunePending(now: number): ReadonlyArray<readonly [string, QaapHandoffPendingLink]> {
        const store = this.getPendingStore();
        return store.list<QaapHandoffPendingLink>().filter(([key, record]) => {
            if (record.expiresAt <= now) {
                store.delete(key);
                return false;
            }
            return true;
        });
    }

    protected newUserCode(now: number): string {
        const live = new Set(this.prunePending(now).map(([, record]) => record.userCode));
        for (; ;) {
            const letters = Array.from({ length: 8 }, () => QAAP_HANDOFF_USER_CODE_ALPHABET[crypto.randomInt(QAAP_HANDOFF_USER_CODE_ALPHABET.length)]).join('');
            const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
            if (!live.has(code)) {
                return code;
            }
        }
    }

    protected ownedEntries(login: string): ReadonlyArray<readonly [string, QaapHandoffLinkRecord]> {
        const owner = login.toLowerCase();
        return this.getLinkStore().list<QaapHandoffLinkRecord>().filter(([, record]) => record.login.toLowerCase() === owner);
    }

    protected summarize(record: QaapHandoffLinkRecord): QaapHandoffDeviceSummary {
        return { id: record.id, deviceName: record.deviceName, createdAt: record.createdAt, lastUsedAt: record.lastUsedAt, scope: 'handoff' };
    }

    protected hash(secret: string): string {
        return crypto.createHash('sha256').update(secret).digest('hex');
    }

    protected getPendingStore(): QaapSqliteStore {
        return this.pendingStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(resolveQaapAuthStorePath()),
            namespace: 'handoff-link-pending',
        });
    }

    protected getLinkStore(): QaapSqliteStore {
        return this.linkStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(resolveQaapAuthStorePath()),
            namespace: 'handoff-link-tokens',
        });
    }
}
