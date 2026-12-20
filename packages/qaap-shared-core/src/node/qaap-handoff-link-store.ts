// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as crypto from 'crypto';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_HANDOFF_DEVICE_ONLINE_MS,
    QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS,
    QAAP_HANDOFF_LINK_INTERVAL_SECONDS,
    QAAP_HANDOFF_LINK_TOKEN_PREFIX,
    QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN,
    QAAP_HANDOFF_MAX_PENDING_LINKS,
    QAAP_HANDOFF_USER_CODE_ALPHABET,
    normalizeQaapHandoffUserCode,
    sanitizeQaapHandoffDeviceName,
    type QaapHandoffDeviceSummary,
    type QaapHandoffLinkTokenError,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapBetaAccessPolicy } from './qaap-beta-access-policy';
import { resolveQaapAuthStorePath } from './qaap-github-session-store';

/** A desktop waiting for its user to approve the code. Keyed by its user code; the device code is kept only as SHA-256. */
export interface QaapHandoffPendingLink {
    readonly id: string;
    readonly userCode: string;
    /** SHA-256 of the device code; the poll index points back to this record by it. */
    readonly deviceCodeHash: string;
    readonly deviceName: string;
    /** Client address that started the flow, shown on the confirmation step (device-code phishing shows up as a mismatch). */
    readonly startedFrom?: string;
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
    /** Last long poll of the desktop (`doc/qaap-move-to-device-handoff.md`): the device is online while it is recent. */
    readonly lastSeenAt?: number;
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
/** How often the pending table is swept for expired rows (and the live count re-read). */
const PENDING_SWEEP_INTERVAL_MS = 60_000;

/**
 * Pending link codes and issued link tokens of the desktop ↔ cloud handoff (`doc/qaap-cloud-handoff.md`).
 * Lives in the auth SQLite database next to the GitHub sessions and the personal API tokens, on the control plane.
 *
 * - The device code (32 random bytes) and the link token (`qaap_lnk_` + 32 random bytes) are stored only as SHA-256.
 * - A pending code expires after 10 minutes, is single-use (deleted when the token is issued, denied or expired) and
 *   can be polled at most once per `interval` seconds. At most {@link QAAP_HANDOFF_MAX_PENDING_LINKS} live codes.
 * - At most {@link QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN} active links per login, checked on approval and again on issue.
 * - Every lookup is by key (user code, device-code hash, token hash, login): no request scans a whole table. The
 *   pending table is swept for expired rows at most once a minute; it is bounded by the cap.
 * - A link token only counts while its login passes the beta access policy, as a GitHub session (and with it a
 *   `qaap_pat_` token) does. Unlike a personal API token it does NOT need a live browser session: the desktop works
 *   without one.
 */
@injectable()
export class QaapHandoffLinkStore {

    protected pendingStore: QaapSqliteStore | undefined;
    protected pendingDeviceIndex: QaapSqliteStore | undefined;
    protected linkStore: QaapSqliteStore | undefined;
    protected loginIndex: QaapSqliteStore | undefined;
    protected readonly betaAccess = new QaapBetaAccessPolicy();
    /** Most live pending codes at once (a subclass may lower it, e.g. in specs). */
    protected readonly maxPendingLinks: number = QAAP_HANDOFF_MAX_PENDING_LINKS;
    /** Live pending codes as of the last sweep, plus starts since then (an upper bound between sweeps). */
    protected livePendingCount = 0;
    protected lastPendingSweepAt: number | undefined;

    /** `undefined` when {@link QAAP_HANDOFF_MAX_PENDING_LINKS} codes are already live. */
    start(rawDeviceName: unknown, now = Date.now(), startedFrom?: string): QaapHandoffLinkStarted | undefined {
        this.sweepPendingIfDue(now);
        if (this.livePendingCount >= this.maxPendingLinks) {
            // The count is an upper bound between sweeps: re-read it once before refusing.
            this.sweepPending(now);
            if (this.livePendingCount >= this.maxPendingLinks) {
                return undefined;
            }
        }
        const deviceCode = crypto.randomBytes(32).toString('base64url');
        const deviceCodeHash = this.hash(deviceCode);
        const userCode = this.newUserCode(now);
        const record: QaapHandoffPendingLink = {
            id: crypto.randomUUID(),
            userCode,
            deviceCodeHash,
            deviceName: sanitizeQaapHandoffDeviceName(rawDeviceName),
            startedFrom: startedFrom?.slice(0, 64),
            createdAt: now,
            expiresAt: now + QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS * 1000,
            interval: QAAP_HANDOFF_LINK_INTERVAL_SECONDS,
            status: 'pending',
        };
        this.getPendingStore().set(userCode, record);
        this.getPendingDeviceIndex().set(deviceCodeHash, userCode);
        this.livePendingCount++;
        return { id: record.id, deviceCode, userCode, expiresIn: QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS, interval: QAAP_HANDOFF_LINK_INTERVAL_SECONDS };
    }

    /** The live pending link for a code the user typed, for the confirmation step. */
    findPending(rawUserCode: unknown, now = Date.now()): QaapHandoffPendingLink | undefined {
        const userCode = normalizeQaapHandoffUserCode(rawUserCode);
        return userCode ? this.livePending(userCode, now) : undefined;
    }

    approve(rawUserCode: unknown, login: string, now = Date.now()): QaapHandoffLinkDecision {
        const record = this.findPending(rawUserCode, now);
        if (!record) {
            return 'not-found';
        }
        if (record.status !== 'pending') {
            return 'already-decided';
        }
        if (this.countActive(login) >= QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN) {
            return 'device-limit';
        }
        this.getPendingStore().set<QaapHandoffPendingLink>(record.userCode, { ...record, status: 'approved', login, decidedAt: now });
        return 'ok';
    }

    deny(rawUserCode: unknown, login: string, now = Date.now()): QaapHandoffLinkDecision {
        const record = this.findPending(rawUserCode, now);
        if (!record) {
            return 'not-found';
        }
        if (record.status !== 'pending') {
            return 'already-decided';
        }
        this.getPendingStore().set<QaapHandoffPendingLink>(record.userCode, { ...record, status: 'denied', login, decidedAt: now });
        return 'ok';
    }

    /** One poll of the token endpoint (RFC 8628 §3.4/3.5). The token is returned exactly once. */
    poll(rawDeviceCode: unknown, now = Date.now()): QaapHandoffLinkPollOutcome {
        if (typeof rawDeviceCode !== 'string' || rawDeviceCode.length === 0 || rawDeviceCode.length > 128) {
            return { kind: 'error', error: 'expired_token' };
        }
        const deviceCodeHash = this.hash(rawDeviceCode);
        const userCode = this.getPendingDeviceIndex().get<string>(deviceCodeHash);
        const record = userCode ? this.getPendingStore().get<QaapHandoffPendingLink>(userCode) : undefined;
        // Unknown and already consumed codes read as expired: the desktop starts over, and nothing tells them apart.
        if (!record || record.deviceCodeHash !== deviceCodeHash) {
            if (userCode) {
                this.getPendingDeviceIndex().delete(deviceCodeHash);
            }
            return { kind: 'error', error: 'expired_token' };
        }
        if (record.expiresAt <= now) {
            this.deletePending(record);
            return { kind: 'error', error: 'expired_token' };
        }
        const store = this.getPendingStore();
        if (record.lastPolledAt !== undefined && now - record.lastPolledAt < record.interval * 1000) {
            store.set<QaapHandoffPendingLink>(record.userCode, { ...record, interval: record.interval + 5, lastPolledAt: now });
            return { kind: 'error', error: 'slow_down' };
        }
        if (record.status === 'denied') {
            this.deletePending(record);
            return { kind: 'error', error: 'access_denied' };
        }
        if (record.status === 'pending' || !record.login) {
            store.set<QaapHandoffPendingLink>(record.userCode, { ...record, lastPolledAt: now });
            return { kind: 'error', error: 'authorization_pending' };
        }
        // Single use: the code is gone before the token leaves this method.
        this.deletePending(record);
        if (this.countActive(record.login) >= QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN) {
            return { kind: 'error', error: 'access_denied' };
        }
        const issued = this.issue(record.login, record.deviceName, now);
        return { kind: 'token', ...issued };
    }

    /**
     * Resolves a presented link token, refreshing its last use (at most once a minute). A token whose login no longer
     * passes the beta access policy does not resolve (and is kept, so re-admitting the login brings it back).
     */
    resolveToken(token: string | undefined, now = Date.now()): QaapHandoffLinkRecord | undefined {
        if (!token?.startsWith(QAAP_HANDOFF_LINK_TOKEN_PREFIX) || token.length > 200) {
            return undefined;
        }
        const key = this.hash(token);
        const record = this.getLinkStore().get<QaapHandoffLinkRecord>(key);
        if (!record || !this.betaAccess.allows(record.login)) {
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
            this.deleteLink(this.hash(token), record.login);
        }
        return record;
    }

    list(login: string, now = Date.now()): QaapHandoffDeviceSummary[] {
        return this.ownedEntries(login)
            .map(([, record]) => this.summarize(record, now))
            .sort((left, right) => right.createdAt - left.createdAt);
    }

    /** Revokes one of the owner's links; false when the id does not belong to them. */
    revoke(login: string, id: string): boolean {
        const entry = this.ownedEntries(login).find(([, record]) => record.id === id);
        return !!entry && this.deleteLink(entry[0], login);
    }

    /** Revokes every link of `login` (account-wide sign-out, "Unlink all"). Returns how many. */
    revokeAllForLogin(login: string): number {
        const entries = this.ownedEntries(login);
        for (const [key] of entries) {
            this.getLinkStore().delete(key);
        }
        this.getLoginIndex().delete(this.loginKey(login));
        return entries.length;
    }

    countActive(login: string): number {
        return this.ownedEntries(login).length;
    }

    protected issue(login: string, deviceName: string, now: number): { token: string; record: QaapHandoffLinkRecord } {
        const token = `${QAAP_HANDOFF_LINK_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
        const record: QaapHandoffLinkRecord = { id: crypto.randomUUID(), login, deviceName, createdAt: now, scope: 'handoff' };
        const key = this.hash(token);
        this.getLinkStore().set(key, record);
        const loginKey = this.loginKey(login);
        const keys = this.getLoginIndex().get<string[]>(loginKey) ?? [];
        this.getLoginIndex().set(loginKey, [...keys.filter(existing => existing !== key), key]);
        return { token, record };
    }

    protected deleteLink(key: string, login: string): boolean {
        const deleted = this.getLinkStore().delete(key);
        const loginKey = this.loginKey(login);
        const keys = this.getLoginIndex().get<string[]>(loginKey);
        if (keys) {
            const rest = keys.filter(existing => existing !== key);
            if (rest.length) {
                this.getLoginIndex().set(loginKey, rest);
            } else {
                this.getLoginIndex().delete(loginKey);
            }
        }
        return deleted;
    }

    protected livePending(userCode: string, now: number): QaapHandoffPendingLink | undefined {
        const record = this.getPendingStore().get<QaapHandoffPendingLink>(userCode);
        if (record && record.expiresAt <= now) {
            this.deletePending(record);
            return undefined;
        }
        return record;
    }

    protected deletePending(record: QaapHandoffPendingLink): void {
        if (this.getPendingStore().delete(record.userCode)) {
            this.livePendingCount = Math.max(0, this.livePendingCount - 1);
        }
        this.getPendingDeviceIndex().delete(record.deviceCodeHash);
    }

    protected sweepPendingIfDue(now: number): void {
        if (this.lastPendingSweepAt === undefined || now - this.lastPendingSweepAt >= PENDING_SWEEP_INTERVAL_MS) {
            this.sweepPending(now);
        }
    }

    /** Deletes expired pending links (and their poll index rows) and re-reads the live count. Bounded by the cap. */
    protected sweepPending(now: number): void {
        this.lastPendingSweepAt = now;
        let live = 0;
        for (const [, record] of this.getPendingStore().list<QaapHandoffPendingLink>()) {
            if (record.expiresAt <= now) {
                this.getPendingStore().delete(record.userCode);
                this.getPendingDeviceIndex().delete(record.deviceCodeHash);
            } else {
                live++;
            }
        }
        this.livePendingCount = live;
    }

    protected newUserCode(now: number): string {
        for (; ;) {
            const letters = Array.from({ length: 8 }, () => QAAP_HANDOFF_USER_CODE_ALPHABET[crypto.randomInt(QAAP_HANDOFF_USER_CODE_ALPHABET.length)]).join('');
            const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
            if (!this.livePending(code, now)) {
                return code;
            }
        }
    }

    /** The owner's links through the login index; index entries whose link is gone are dropped on the way. */
    protected ownedEntries(login: string): ReadonlyArray<readonly [string, QaapHandoffLinkRecord]> {
        const loginKey = this.loginKey(login);
        const keys = this.getLoginIndex().get<string[]>(loginKey) ?? [];
        const entries: Array<readonly [string, QaapHandoffLinkRecord]> = [];
        for (const key of keys) {
            const record = this.getLinkStore().get<QaapHandoffLinkRecord>(key);
            if (record && record.login.toLowerCase() === login.toLowerCase()) {
                entries.push([key, record]);
            }
        }
        if (entries.length !== keys.length) {
            if (entries.length) {
                this.getLoginIndex().set(loginKey, entries.map(([key]) => key));
            } else {
                this.getLoginIndex().delete(loginKey);
            }
        }
        return entries;
    }

    /** The device polled just now (presence). Returns the record, or `undefined` when the login has no such device. */
    touchSeen(login: string, deviceId: string, now = Date.now()): QaapHandoffLinkRecord | undefined {
        const entry = this.ownedEntries(login).find(([, record]) => record.id === deviceId);
        if (!entry) {
            return undefined;
        }
        const updated: QaapHandoffLinkRecord = { ...entry[1], lastSeenAt: now };
        this.getLinkStore().set(entry[0], updated);
        return updated;
    }

    /** One of the login's devices that polled within {@link QAAP_HANDOFF_DEVICE_ONLINE_MS}. */
    findOnlineDevice(login: string, deviceId: string, now = Date.now()): QaapHandoffDeviceSummary | undefined {
        return this.list(login, now).find(device => device.id === deviceId && device.online);
    }

    protected summarize(record: QaapHandoffLinkRecord, now = Date.now()): QaapHandoffDeviceSummary {
        return {
            id: record.id, deviceName: record.deviceName, createdAt: record.createdAt, lastUsedAt: record.lastUsedAt, scope: 'handoff',
            ...(record.lastSeenAt ? { lastSeenAt: record.lastSeenAt } : {}),
            online: record.lastSeenAt !== undefined && now - record.lastSeenAt < QAAP_HANDOFF_DEVICE_ONLINE_MS,
        };
    }

    protected loginKey(login: string): string {
        return login.toLowerCase();
    }

    protected hash(secret: string): string {
        return crypto.createHash('sha256').update(secret).digest('hex');
    }

    protected createStore(namespace: string): QaapSqliteStore {
        return new QaapSqliteStore({ databasePath: resolveQaapSqlitePath(resolveQaapAuthStorePath()), namespace });
    }

    protected getPendingStore(): QaapSqliteStore {
        return this.pendingStore ??= this.createStore('handoff-link-pending');
    }

    protected getPendingDeviceIndex(): QaapSqliteStore {
        return this.pendingDeviceIndex ??= this.createStore('handoff-link-pending-devices');
    }

    protected getLinkStore(): QaapSqliteStore {
        return this.linkStore ??= this.createStore('handoff-link-tokens');
    }

    protected getLoginIndex(): QaapSqliteStore {
        return this.loginIndex ??= this.createStore('handoff-link-tokens-by-login');
    }
}
