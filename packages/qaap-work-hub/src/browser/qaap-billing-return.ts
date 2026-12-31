// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    confirmQaapBillingCheckout,
    fetchQaapBilling,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';

export interface QaapBillingReturnResult {
    readonly kind: 'success' | 'cancel' | 'none';
    /** True when the return path should open Billing focused on the active plan. */
    readonly openBilling: boolean;
    /** The plan the checkout confirmed (or the one the account is on after polling); set on success. */
    readonly planId?: string;
}

function clearBillingReturnQuery(): void {
    try {
        const url = new URL(window.location.href);
        if (!url.searchParams.has('qaapBilling')) {
            return;
        }
        url.searchParams.delete('qaapBilling');
        url.searchParams.delete('plan');
        url.searchParams.delete('checkout');
        // Added by Whop to the return address.
        for (const name of ['receipt_id', 'payment_id', 'checkout_status', 'status', 'state_id']) {
            url.searchParams.delete(name);
        }
        const next = `${url.pathname}${url.search}${url.hash}`;
        window.history.replaceState({}, '', next);
    } catch {
        /* ignore */
    }
}

async function waitForPlan(
    expectedPlanId: string | undefined,
    attempts: number = 8,
    delayMs: number = 400,
): Promise<string | undefined> {
    for (let i = 0; i < attempts; i++) {
        const data = await fetchQaapBilling();
        const planId = data?.entitlements.planId;
        if (!expectedPlanId || planId === expectedPlanId) {
            return planId;
        }
        await new Promise(resolve => window.setTimeout(resolve, delayMs));
    }
    const fallback = await fetchQaapBilling();
    return fallback?.entitlements.planId;
}

/**
 * Handle `?qaapBilling=success|cancel` after the hosted checkout returns.
 * Confirms the checkout (`?checkout=<id>`, so the plan updates without waiting on the webhook), clears the
 * query string, and signals the shell to open the Billing sheet on the current plan.
 */
export async function handleQaapBillingReturn(): Promise<QaapBillingReturnResult> {
    let flag: string | null = null;
    let checkoutId: string | undefined;
    let expectedPlan: string | undefined;
    try {
        const url = new URL(window.location.href);
        flag = url.searchParams.get('qaapBilling');
        checkoutId = url.searchParams.get('checkout')?.trim() || undefined;
        expectedPlan = url.searchParams.get('plan')?.trim() || undefined;
    } catch {
        return { kind: 'none', openBilling: false };
    }
    if (!flag) {
        return { kind: 'none', openBilling: false };
    }
    clearBillingReturnQuery();
    if (flag === 'cancel') {
        return { kind: 'cancel', openBilling: false };
    }
    if (flag !== 'success') {
        return { kind: 'none', openBilling: false };
    }
    // A return without a valid checkout id (the best-effort update failed) falls back to polling entitlements.
    let planId: string | undefined;
    if (checkoutId && /^[A-Za-z0-9_-]{1,120}$/.test(checkoutId)) {
        try {
            planId = (await confirmQaapBillingCheckout(checkoutId))?.entitlements.planId;
        } catch (error) {
            console.warn('[qaap-billing] confirm-checkout failed; polling entitlements', error);
            planId = await waitForPlan(expectedPlan);
        }
    } else {
        planId = await waitForPlan(expectedPlan);
    }
    if (planId) {
        const accountMenuImport = await import('./qaap-workbench-account-menu.js');
        const accountMenuModule = (accountMenuImport as unknown as {
            default?: typeof accountMenuImport;
        }).default ?? accountMenuImport;
        const { rememberQaapAccountBillingPlanId } = accountMenuModule;
        rememberQaapAccountBillingPlanId(planId);
    }
    return { kind: 'success', openBilling: true, planId };
}
