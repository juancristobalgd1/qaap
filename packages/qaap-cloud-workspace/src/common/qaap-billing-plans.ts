// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Product billing catalog (bring-your-own AI).
 *
 * Qaap never pays for model usage: users sign in to their own agent subscriptions or paste their own
 * API keys. A plan therefore meters only the workspace itself: how many repositories can be active,
 * how much storage they may use, how many agents run at once, the memory and CPU a project container
 * gets, and how long an idle workspace keeps running before it pauses. Prices are USD per month; paid
 * plans are checked out through the hosted subscription flow.
 */

/** `free` is an account without a cloud plan: the desktop app on its own computer, nothing that runs on our servers. */
export type QaapBillingPlanId = 'free' | 'starter' | 'pro';

/** The plans sold through the hosted checkout. */
export type QaapPaidPlanId = Exclude<QaapBillingPlanId, 'free'>;

export interface QaapBillingPlan {
    readonly id: QaapBillingPlanId;
    readonly priceUsdMonthly: number;
    /** Container memory choices per project, in GB. */
    readonly memoryOptionsGb: readonly number[];
    readonly defaultMemoryGb: number;
    /** CPU cores per tenant container. */
    readonly cpuLimit: number;
    readonly storageGb: number;
    /** `-1` means unlimited: the plans are sized by `storageGb`, not by how many projects fit in it. */
    readonly maxActiveRepos: number;
    readonly maxConcurrentAgents: number;
    /** Minutes without activity before an idle workspace pauses. */
    readonly idlePauseMinutes: number;
}

/** Subscription state as Qaap sees it, mapped from the payment provider's status. */
export type QaapBillingSubscriptionStatus = 'active' | 'past_due' | 'canceled' | 'pending';

export interface QaapBillingAccount {
    readonly login: string;
    readonly planId: QaapBillingPlanId;
    readonly updatedAt: string;
    /** Payment provider that holds the subscription. */
    readonly provider?: 'whop';
    readonly customerId?: string;
    readonly subscriptionId?: string;
    /** Unix seconds the current subscription was bought. */
    readonly subscriptionStartedAt?: number;
    /** Last subscription status applied (`active`, `past_due`, `canceled`, `pending`). */
    readonly subscriptionStatus?: string;
    /** Subscriptions a newer purchase replaced that the provider has not confirmed as ended: they would keep billing. */
    readonly subscriptionsToEnd?: readonly string[];
    /** ISO date of the first failed renewal; the account keeps its access for {@link QAAP_PAST_DUE_GRACE_MS}. */
    readonly pastDueSince?: string;
    /** Unix seconds of the newest subscription state applied; older, out-of-order deliveries are ignored. */
    readonly subscriptionEventAt?: number;
}

/** Snapshot of what an account's plan allows; built by {@link entitlementsFor}. */
export interface QaapBillingEntitlements {
    readonly planId: QaapBillingPlanId;
    readonly priceUsdMonthly: number;
    readonly memoryOptionsGb: readonly number[];
    readonly defaultMemoryGb: number;
    readonly cpuLimit: number;
    readonly storageGb: number;
    readonly maxActiveRepos: number;
    readonly maxConcurrentAgents: number;
    readonly idlePauseMinutes: number;
}

export const QAAP_BILLING_PLANS: readonly QaapBillingPlan[] = [
    {
        id: 'free',
        priceUsdMonthly: 0,
        memoryOptionsGb: [2],
        defaultMemoryGb: 2,
        cpuLimit: 1,
        storageGb: 2,
        maxActiveRepos: -1,
        maxConcurrentAgents: 1,
        idlePauseMinutes: 15,
    },
    {
        id: 'starter',
        priceUsdMonthly: 4.99,
        memoryOptionsGb: [2],
        defaultMemoryGb: 2,
        cpuLimit: 2,
        storageGb: 10,
        maxActiveRepos: -1,
        maxConcurrentAgents: 2,
        idlePauseMinutes: 30,
    },
    {
        id: 'pro',
        priceUsdMonthly: 12,
        memoryOptionsGb: [2, 4],
        defaultMemoryGb: 2,
        cpuLimit: 4,
        storageGb: 30,
        maxActiveRepos: -1,
        maxConcurrentAgents: 4,
        idlePauseMinutes: 360,
    },
];

/** Whop retries a failed renewal for days: the cloud stays open meanwhile. */
export const QAAP_PAST_DUE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether the account may use anything that runs on our servers: the web and mobile app, and handoffs from the desktop. */
export function hasQaapCloudAccess(account: Pick<QaapBillingAccount, 'planId' | 'pastDueSince'>, now = Date.now()): boolean {
    const pastDue = account.pastDueSince ? Date.parse(account.pastDueSince) : NaN;
    return account.planId !== 'free' && !(now - pastDue >= QAAP_PAST_DUE_GRACE_MS);
}

export function isQaapBillingPlanId(value: string): value is QaapBillingPlanId {
    return value === 'free' || isQaapPaidPlanId(value);
}

export function isQaapPaidPlanId(value: string): value is QaapPaidPlanId {
    return value === 'starter' || value === 'pro';
}

export function getQaapBillingPlan(planId: QaapBillingPlanId): QaapBillingPlan {
    const plan = QAAP_BILLING_PLANS.find(entry => entry.id === planId);
    if (!plan) {
        throw new Error(`Unknown billing plan: ${planId}`);
    }
    return plan;
}

/**
 * Parses a plan id from env or persisted data. The retired `team` plan maps to `pro`, so records
 * written before it was removed keep a paid plan instead of falling back to Starter.
 */
export function parseQaapBillingPlanId(value: string | undefined, fallback: QaapBillingPlanId = 'starter'): QaapBillingPlanId {
    const normalized = value?.trim().toLowerCase();
    if (normalized === 'team') {
        return 'pro';
    }
    return normalized && isQaapBillingPlanId(normalized) ? normalized : fallback;
}

export function entitlementsFor(account: QaapBillingAccount): QaapBillingEntitlements {
    const plan = getQaapBillingPlan(account.planId);
    return {
        planId: plan.id,
        priceUsdMonthly: plan.priceUsdMonthly,
        memoryOptionsGb: [...plan.memoryOptionsGb],
        defaultMemoryGb: plan.defaultMemoryGb,
        cpuLimit: plan.cpuLimit,
        storageGb: plan.storageGb,
        maxActiveRepos: plan.maxActiveRepos,
        maxConcurrentAgents: plan.maxConcurrentAgents,
        idlePauseMinutes: plan.idlePauseMinutes,
    };
}

export function wouldExceedActiveRepoLimit(
    maxActiveRepos: number,
    currentCount: number,
    alreadyActive: boolean,
): boolean {
    if (alreadyActive || maxActiveRepos < 0) {
        return false;
    }
    return currentCount >= maxActiveRepos;
}
