// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_BILLING_PLANS,
    entitlementsFor,
    getQaapBillingPlan,
    hasQaapCloudAccess,
    parseQaapBillingPlanId,
    type QaapBillingAccount,
    type QaapBillingEntitlements,
    type QaapBillingPlanId,
    type QaapBillingSubscriptionStatus,
} from '../common/qaap-billing-plans';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isWhopBillingConfigured } from './qaap-whop-billing';

/** Payment providers retry a failed delivery for days; keep handled ids well past that. */
const BILLING_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface QaapBillingSubscriptionUpdate {
    readonly status: QaapBillingSubscriptionStatus;
    /** Paid plan to grant while `active`; when absent an active subscription keeps the current plan. */
    readonly planId?: QaapBillingPlanId;
    readonly subscriptionId?: string;
    readonly customerId?: string;
    /** Unix seconds of the moment this state was read from the provider. */
    readonly eventCreated: number;
    /** Unix seconds the subscription was bought: only a newer purchase may take over from the account's current one. */
    readonly subscriptionStartedAt?: number;
}

@injectable()
export class QaapBillingStore {

    protected filePath = process.env.QAAP_BILLING_STORE_PATH?.trim()
        || path.join(os.homedir(), '.qaap', 'billing-accounts.json');
    protected writeChain: Promise<void> = Promise.resolve();
    protected sqliteStore: QaapSqliteStore | undefined;
    protected billingEventStore: QaapSqliteStore | undefined;
    protected legacyMigrated = false;
    /** Warm sync peek for concurrency / catalog gates (keyed by normalized login). */
    protected entitlementsCache = new Map<string, QaapBillingEntitlements>();
    protected static readonly ENTITLEMENTS_CACHE_MAX = 512;
    /** Short TTL cache for normalized accounts so hot proxy checks avoid the global write lock and SQLite on every request. */
    protected static readonly ACCOUNT_CACHE_TTL_MS = 5_000;
    protected static readonly ACCOUNT_CACHE_MAX = 512;
    protected accountCache: Map<string, { readonly account: QaapBillingAccount; readonly cachedAt: number }> | undefined;
    protected pendingWrites = 0;
    protected cachedOperatorsEnv: string | undefined;
    protected cachedOperatorsSet: Set<string> | undefined;

    static normalizeLogin(login: string): string {
        return login.trim().toLowerCase();
    }

    async getEntitlements(login: string, now: Date = new Date()): Promise<QaapBillingEntitlements> {
        const account = await this.getOrCreateAccount(login, now);
        return entitlementsFor(account);
    }

    peekEntitlements(login: string | undefined): QaapBillingEntitlements | undefined {
        const key = login?.trim();
        if (!key) {
            return undefined;
        }
        return this.entitlementsCache.get(QaapBillingStore.normalizeLogin(key));
    }

    /**
     * Per-user concurrent agent cap: `min(ops ceiling, plan)`.
     * Ops can only lower the cap via `QAAP_MAX_CONCURRENT_AGENTS_PER_USER`.
     * Cold peek falls back to the default plan until the account is warmed.
     * The desktop app runs on its owner's computer and has no plan: only the operator ceiling, and the runner's own, apply.
     */
    maxConcurrentAgentsForOwner(login: string | undefined): number {
        if (isQaapDesktopRuntime()) {
            return process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER?.trim() ? this.envConcurrentAgentsCeiling() : Number.POSITIVE_INFINITY;
        }
        return Math.min(this.envConcurrentAgentsCeiling(), this.planConcurrentAgentsForOwner(login));
    }

    /** Whether a larger plan would let `login` run more agents at once on this server. */
    canRaiseConcurrentAgents(login: string | undefined): boolean {
        return !isQaapDesktopRuntime() && this.planConcurrentAgentsForOwner(login) < this.envConcurrentAgentsCeiling()
            && this.planConcurrentAgentsForOwner(login) < Math.max(...QAAP_BILLING_PLANS.map(plan => plan.maxConcurrentAgents));
    }

    protected envConcurrentAgentsCeiling(): number {
        const raw = process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER?.trim();
        if (raw) {
            const parsed = Number.parseInt(raw, 10);
            if (Number.isFinite(parsed) && parsed > 0) {
                return parsed;
            }
        }
        return Math.max(...QAAP_BILLING_PLANS.map(plan => plan.maxConcurrentAgents));
    }

    protected planConcurrentAgentsForOwner(login: string | undefined): number {
        return this.peekEntitlements(login)?.maxConcurrentAgents
            ?? getQaapBillingPlan(this.defaultPlanId()).maxConcurrentAgents;
    }

    protected rememberEntitlements(login: string, account: QaapBillingAccount): QaapBillingEntitlements {
        const entitlements = entitlementsFor(account);
        if (!this.entitlementsCache) {
            this.entitlementsCache = new Map();
        }
        const normalized = QaapBillingStore.normalizeLogin(login);
        this.entitlementsCache.delete(normalized);
        this.entitlementsCache.set(normalized, entitlements);
        while (this.entitlementsCache.size > QaapBillingStore.ENTITLEMENTS_CACHE_MAX) {
            const oldest = this.entitlementsCache.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.entitlementsCache.delete(oldest);
        }
        return entitlements;
    }

    protected cloneAccount(account: QaapBillingAccount): QaapBillingAccount {
        return account.subscriptionsToEnd
            ? { ...account, subscriptionsToEnd: [...account.subscriptionsToEnd] }
            : { ...account };
    }

    protected rememberAccount(normalizedKey: string, account: QaapBillingAccount, nowMs = Date.now()): void {
        if (!this.accountCache) {
            this.accountCache = new Map();
        }
        const copy = this.cloneAccount(account);
        this.accountCache.delete(normalizedKey);
        this.accountCache.set(normalizedKey, { account: copy, cachedAt: nowMs });
        while (this.accountCache.size > QaapBillingStore.ACCOUNT_CACHE_MAX) {
            const oldest = this.accountCache.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.accountCache.delete(oldest);
        }
        this.rememberEntitlements(normalizedKey, copy);
    }

    protected peekFreshAccount(normalizedKey: string, nowMs = Date.now()): QaapBillingAccount | undefined {
        if ((this.pendingWrites ?? 0) > 0) {
            return undefined;
        }
        const entry = this.accountCache?.get(normalizedKey);
        if (!entry) {
            return undefined;
        }
        if (nowMs - entry.cachedAt >= QaapBillingStore.ACCOUNT_CACHE_TTL_MS) {
            this.accountCache?.delete(normalizedKey);
            return undefined;
        }
        return this.cloneAccount(entry.account);
    }

    protected isOperatorLogin(normalizedKey: string): boolean {
        const raw = process.env.QAAP_OPERATOR_LOGINS ?? '';
        if (this.cachedOperatorsEnv !== raw || !this.cachedOperatorsSet) {
            const set = new Set<string>();
            for (const entry of raw.split(',')) {
                const normalized = QaapBillingStore.normalizeLogin(entry);
                if (normalized) {
                    set.add(normalized);
                }
            }
            this.cachedOperatorsEnv = raw;
            this.cachedOperatorsSet = set;
        }
        return this.cachedOperatorsSet.has(normalizedKey);
    }

    async getOrCreateAccount(login: string, now: Date = new Date()): Promise<QaapBillingAccount> {
        const key = QaapBillingStore.normalizeLogin(login);
        const fast = this.peekFreshAccount(key);
        if (fast) {
            return fast;
        }
        return this.withLock(async () => {
            const cached = this.peekFreshAccount(key);
            if (cached) {
                return cached;
            }
            const existing = this.readAccount(key);
            const next = this.normalizeAccount(existing ?? this.createDefaultAccount(key, now));
            if (!existing || JSON.stringify(existing) !== JSON.stringify(next)) {
                this.writeAccount(key, next);
            }
            this.rememberAccount(key, next);
            return this.cloneAccount(next);
        });
    }

    /**
     * Apply a plan change (provider webhook, confirmed Checkout, or local/dev activate). Only the plan and its
     * subscription references change: the workspace limits come from the catalog on every read.
     */
    async setPlan(
        login: string,
        planId: QaapBillingPlanId,
        subscription?: {
            readonly customerId?: string;
            readonly subscriptionId?: string;
            readonly clearSubscription?: boolean;
        },
        now: Date = new Date(),
    ): Promise<QaapBillingAccount> {
        const key = QaapBillingStore.normalizeLogin(login);
        return this.withWriteLock(async () => {
            const current = this.normalizeAccount(this.readAccount(key) ?? this.createDefaultAccount(key, now));
            const next: QaapBillingAccount = {
                ...this.withPlan(current, key, planId, now),
                customerId: subscription?.customerId ?? current.customerId,
                subscriptionId: subscription?.clearSubscription
                    ? undefined
                    : (subscription?.subscriptionId ?? current.subscriptionId),
            };
            this.writeAccount(key, next);
            this.rememberAccount(key, next);
            return this.cloneAccount(next);
        });
    }

    /**
     * Applies a subscription state read from Whop (webhook re-fetch or confirmed checkout).
     * `active` grants `planId` (or keeps the current plan); `canceled` ends the cloud plan; `past_due` keeps it for a
     * few days (see `hasQaapCloudAccess`) while the provider retries the payment; `pending` changes no plan.
     * States older than the newest applied one are ignored, and so are those of a subscription other than the account's
     * current one, unless it is active and was bought later.
     */
    async applySubscription(
        login: string,
        update: QaapBillingSubscriptionUpdate,
        now: Date = new Date(),
    ): Promise<{ readonly applied: boolean; readonly account: QaapBillingAccount }> {
        const key = QaapBillingStore.normalizeLogin(login);
        return this.withWriteLock(async () => {
            const current = this.normalizeAccount(this.readAccount(key) ?? this.createDefaultAccount(key, now));
            const stale = (current.subscriptionEventAt ?? 0) > update.eventCreated;
            const otherSubscription = !!current.subscriptionId && !!update.subscriptionId
                && current.subscriptionId !== update.subscriptionId;
            const replaces = update.status === 'active' && (update.subscriptionStartedAt ?? 0) > (current.subscriptionStartedAt ?? 0);
            // Late updates of a replaced subscription never bring its plan or id back.
            if (stale || (otherSubscription && !replaces)) {
                this.rememberAccount(key, current);
                return { applied: false, account: this.cloneAccount(current) };
            }
            let planId: QaapBillingPlanId = current.planId;
            if (update.status === 'active') {
                planId = update.planId ?? current.planId;
            } else if (update.status === 'canceled') {
                planId = 'free';
            }
            const base = planId === current.planId ? current : this.withPlan(current, key, planId, now);
            const next: QaapBillingAccount = {
                ...base,
                provider: 'whop',
                updatedAt: now.toISOString(),
                customerId: update.customerId ?? current.customerId,
                subscriptionId: update.status === 'canceled'
                    ? undefined
                    : (update.subscriptionId ?? current.subscriptionId),
                subscriptionStartedAt: update.subscriptionStartedAt ?? current.subscriptionStartedAt,
                subscriptionStatus: update.status,
                pastDueSince: update.status === 'past_due' ? current.pastDueSince ?? now.toISOString()
                    : update.status === 'pending' ? current.pastDueSince : undefined,
                subscriptionEventAt: Math.max(current.subscriptionEventAt ?? 0, update.eventCreated),
            };
            this.writeAccount(key, next);
            this.rememberAccount(key, next);
            return { applied: true, account: this.cloneAccount(next) };
        });
    }

    /**
     * Tenant backend only: the plan the control plane, which owns billing, signed for this user. The allowances this
     * process enforces (agents, storage) follow it from the next read.
     */
    async adoptControlPlanePlan(login: string, planId: QaapBillingPlanId): Promise<void> {
        if (this.peekEntitlements(login)?.planId !== planId && (await this.getOrCreateAccount(login)).planId !== planId) {
            await this.setPlan(login, planId, { clearSubscription: true });
        }
    }

    /**
     * Control plane only: the plan to sign into an assertion for `login`'s tenant backend. `undefined` when it cannot be
     * read, and the tenant then keeps the one it has: billing trouble must not stop the user's work.
     */
    async planToSign(login: string): Promise<QaapBillingPlanId | undefined> {
        try {
            return (await this.getEntitlements(login)).planId;
        } catch (error) {
            console.warn('[qaap-billing] could not read the plan to sign:', error instanceof Error ? error.message : String(error));
            return undefined;
        }
    }

    /** The login whose account holds `subscriptionId`, for provider objects without our metadata. */
    async findLoginBySubscription(subscriptionId: string): Promise<string | undefined> {
        const all = await this.readAll();
        return Object.values(all).find(account => account.subscriptionId === subscriptionId)?.login;
    }

    /**
     * Control plane only: whether `login` may use the cloud. Operators always may, so a billing mistake never locks the
     * owner out. An unreadable account is let in: a broken store must not stop paying users.
     */
    async hasCloudAccess(login: string, now = Date.now()): Promise<boolean> {
        const key = QaapBillingStore.normalizeLogin(login);
        if (this.isOperatorLogin(key)) {
            return true;
        }
        try {
            return hasQaapCloudAccess(await this.getOrCreateAccount(key), now);
        } catch (error) {
            console.warn('[qaap-billing] could not check the cloud plan:', error instanceof Error ? error.message : String(error));
            return true;
        }
    }

    /** The accounts with a subscription to check against the provider, or a replaced one still to end. */
    async listSubscribedAccounts(): Promise<QaapBillingAccount[]> {
        return Object.values(await this.readAll())
            .filter(account => account.provider === 'whop' && !!(account.subscriptionId || account.subscriptionsToEnd?.length));
    }

    /** Remembers (or forgets) that a replaced subscription still has to be ended. */
    async setSubscriptionToEnd(login: string, subscriptionId: string, pending: boolean): Promise<void> {
        const key = QaapBillingStore.normalizeLogin(login);
        await this.withWriteLock(async () => {
            const current = this.readAccount(key);
            if (current) {
                const others = (current.subscriptionsToEnd ?? []).filter(id => id !== subscriptionId);
                const next = this.normalizeAccount({ ...current, subscriptionsToEnd: pending ? [...others, subscriptionId] : others });
                this.writeAccount(key, next);
                this.rememberAccount(key, next);
            }
        });
    }

    async hasProcessedBillingEvent(eventId: string): Promise<boolean> {
        return this.getBillingEventStore().get<number>(eventId) !== undefined;
    }

    /** Records a handled webhook event id; ids older than the retention window are pruned. */
    async markBillingEventProcessed(eventId: string, now: Date = new Date()): Promise<void> {
        const store = this.getBillingEventStore();
        const cutoff = now.getTime() - BILLING_EVENT_RETENTION_MS;
        const doomed: string[] = [];
        for (const [id, processedAt] of store.list<number>()) {
            if (id !== eventId && processedAt < cutoff) {
                doomed.push(id);
            }
        }
        store.applyBatch([[eventId, now.getTime()]], doomed);
    }

    protected withPlan(current: QaapBillingAccount, login: string, planId: QaapBillingPlanId, now: Date): QaapBillingAccount {
        return {
            ...current,
            login,
            planId,
            updatedAt: now.toISOString(),
        };
    }

    /**
     * The plan of a new account: none where plans are sold. A server without checkout (a personal installation, the
     * desktop app) gives the Starter allowances, as nobody there could buy one.
     */
    protected defaultPlanId(): QaapBillingPlanId {
        return parseQaapBillingPlanId(process.env.QAAP_BILLING_DEFAULT_PLAN, isWhopBillingConfigured() ? 'free' : 'starter');
    }

    protected createDefaultAccount(login: string, now: Date): QaapBillingAccount {
        return {
            login,
            planId: this.defaultPlanId(),
            updatedAt: now.toISOString(),
        };
    }

    /**
     * Keeps only the current account fields. Records persisted before the plan catalog changed still
     * carry credit / runtime meters and the retired `team` plan: the meters are dropped and `team` maps to `pro`.
     * A subscription of an earlier payment provider is dropped with its ids: nothing can bill or cancel it any more.
     */
    protected normalizeAccount(account: QaapBillingAccount): QaapBillingAccount {
        const retiredProvider = account.provider !== undefined && account.provider !== 'whop';
        const base = {
            login: account.login,
            planId: retiredProvider ? this.defaultPlanId() : parseQaapBillingPlanId(account.planId),
            updatedAt: account.updatedAt,
        };
        return account.provider !== 'whop' ? base : {
            ...base,
            provider: account.provider,
            customerId: account.customerId,
            subscriptionId: account.subscriptionId,
            subscriptionStartedAt: account.subscriptionStartedAt,
            subscriptionStatus: account.subscriptionStatus,
            pastDueSince: account.pastDueSince,
            subscriptionEventAt: account.subscriptionEventAt,
            subscriptionsToEnd: account.subscriptionsToEnd?.length ? account.subscriptionsToEnd : undefined,
        };
    }

    protected async withLock<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.writeChain.then(fn, fn);
        this.writeChain = run.then(() => undefined, () => undefined);
        return run;
    }

    protected async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
        this.pendingWrites = (this.pendingWrites ?? 0) + 1;
        try {
            return await this.withLock(fn);
        } finally {
            this.pendingWrites = Math.max(0, (this.pendingWrites ?? 1) - 1);
        }
    }

    protected ensureReadyStore(): QaapSqliteStore {
        const store = this.getSqliteStore();
        if (!this.legacyMigrated) {
            this.legacyMigrated = true;
            try {
                store.migrateLegacy<QaapBillingAccount>(raw => {
                    const parsed = JSON.parse(raw) as Record<string, QaapBillingAccount>;
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                        return [];
                    }
                    // Migrate legacy mixed-case keys to lowercase.
                    return Object.entries(parsed).map(([key, account]) => {
                        const login = QaapBillingStore.normalizeLogin(account?.login || key);
                        return [login, { ...account, login }] as const;
                    });
                });
            } catch {
                // A malformed legacy file must not hide valid SQLite state.
            }
        }
        return store;
    }

    protected readAccount(normalizedKey: string): (QaapBillingAccount) | undefined {
        try {
            const account = this.ensureReadyStore().get<QaapBillingAccount>(normalizedKey);
            if (!account) {
                return undefined;
            }
            const login = QaapBillingStore.normalizeLogin(account.login || normalizedKey);
            return { ...account, login };
        } catch {
            return undefined;
        }
    }

    protected writeAccount(normalizedKey: string, account: QaapBillingAccount): void {
        this.accountCache?.delete(normalizedKey);
        this.ensureReadyStore().set(normalizedKey, account);
    }

    protected async readAll(): Promise<Record<string, QaapBillingAccount>> {
        try {
            const store = this.ensureReadyStore();
            const normalized: Record<string, QaapBillingAccount> = {};
            for (const [key, account] of store.list<QaapBillingAccount>()) {
                const login = QaapBillingStore.normalizeLogin(account?.login || key);
                normalized[login] = { ...account, login };
            }
            return normalized;
        } catch {
            return {};
        }
    }

    protected async writeAll(data: Record<string, QaapBillingAccount>): Promise<void> {
        this.getSqliteStore().replace(Object.entries(data));
    }

    protected getBillingEventStore(): QaapSqliteStore {
        return this.billingEventStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(this.filePath),
            namespace: 'billing-subscription-events',
        });
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(this.filePath),
            namespace: 'billing-accounts',
            legacyPath: this.filePath,
        });
    }
}
