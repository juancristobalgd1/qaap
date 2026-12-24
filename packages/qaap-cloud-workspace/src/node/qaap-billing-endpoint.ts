// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { Application, Request, Response } from '@theia/core/shared/express';
import { json, raw } from 'body-parser';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { QaapExpressRouteOrder } from '@theia/qaap-shared-core/lib/node/qaap-express-route-order';
import {
    QAAP_BILLING_API_PATH,
    QAAP_BILLING_CANCEL_API_PATH,
    QAAP_BILLING_CHECKOUT_API_PATH,
    QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH,
    QAAP_BILLING_DETAILS_API_PATH,
    QAAP_BILLING_INVOICE_PDF_API_PATH,
    QAAP_BILLING_DEV_ACTIVATE_API_PATH,
    QAAP_BILLING_WEBHOOK_API_PATH,
} from '../common/qaap-cloud-api-types';
import {
    QAAP_BILLING_PLANS,
    entitlementsFor,
    isQaapBillingPlanId,
    isQaapPaidPlanId,
    type QaapBillingAccount,
    type QaapPaidPlanId,
    type QaapBillingSubscriptionStatus,
} from '../common/qaap-billing-plans';
import { QAAP_TENANT_BACKEND_ASSERTION_HEADER, QAAP_TENANT_BACKEND_SECRET_ENV, QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode, verifyQaapTenantBackendAssertion } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    WhopApiError,
    cancelWhopMembershipAtPeriodEnd,
    cancelWhopMembershipNow,
    createWhopSubscriptionCheckout,
    fetchRecentWhopMemberships,
    fetchWhopMembership,
    fetchWhopPaymentPdf,
    fetchWhopPayments,
    findWhopMembershipByCheckout,
    isBillingDevActivateEnabled,
    isWhopBillingConfigured,
    resolveBillingPublicOrigin,
    verifyWhopWebhook,
    whopMembershipIdFromEvent,
    type QaapWhopCardSummary,
    type QaapWhopMembershipState,
    type QaapWhopPaymentOwner,
    type QaapWhopPaymentSummary,
    type QaapWhopWebhookEvent,
} from './qaap-whop-billing';
import { QaapBillingStore, type QaapBillingSubscriptionUpdate } from './qaap-billing-store';
import { QaapTenantStorageQuotaService } from './qaap-tenant-storage-quota-service';

/** Whop's view of every subscription is read again this often (see {@link QaapBillingEndpoint.reconcile}). */
const RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_RECONCILE_MS = 5 * 60 * 1000;
const CHECKOUT_PLAN_IDS: readonly QaapPaidPlanId[] = ['starter', 'pro'];

/** Subscription states that still bill the account: a checkout for the same plan is refused, and a replaced one is cancelled. */
const PAYING_SUBSCRIPTION_STATUSES: readonly string[] = ['active', 'past_due'];

/** The first measurement of a big workspace can take long: the page then shows the plan without the used space. */
const STORAGE_USAGE_WAIT_MS = 5000;

const unixSecondsNow = (): number => Math.floor(Date.now() / 1000);

interface QaapBillingDetails {
    storageUsedBytes?: number;
    renewsAt?: string;
    /** The paid period ends here and does not renew. */
    endsAt?: string;
    /** Whop's own page for this subscription: card, receipts, cancellation. */
    manageUrl?: string;
    paymentMethod?: QaapWhopCardSummary;
    invoices?: Array<QaapWhopPaymentSummary & { readonly pdfPath?: string }>;
}

/** A return from the checkout carries the id this server made (`crypto.randomUUID`). */
const CHECKOUT_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Billing entitlements and Whop subscriptions for the Starter and Pro monthly plans. Subscription state is always re-read
 * from Whop before it is applied, so a webhook, a return from the checkout and a cancel all converge on its current state.
 *
 * It belongs to the control plane: the API key, the webhook and the accounts live only there (the tenant proxy never
 * forwards these routes). A tenant backend serves none of them and only learns its user's plan, from the control plane's
 * signed assertion.
 */
@injectable()
export class QaapBillingEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapBillingStore)
    protected readonly store: QaapBillingStore;

    @inject(QaapTenantStorageQuotaService) @optional()
    protected readonly storage: QaapTenantStorageQuotaService | undefined;

    /** Event ids being handled right now, so a concurrent redelivery is not applied twice. */
    protected readonly billingEventsInFlight = new Set<string>();
    protected reconcileTimers: NodeJS.Timeout[] = [];
    protected reconciling = false;

    onStart(server: http.Server): void {
        if (isQaapTenantBackendMode()) {
            server.prependListener('request', request => this.adoptAssertedPlan(request));
            // A WebSocket handshake never raises `request`, and it can be the first contact after a cold start.
            server.prependListener('upgrade', request => this.adoptAssertedPlan(request));
            return;
        }
        const run = (): void => {
            this.reconcile().catch(error => this.warnReconcile('accounts', error));
        };
        this.reconcileTimers = [setTimeout(run, FIRST_RECONCILE_MS), setInterval(run, RECONCILE_INTERVAL_MS)];
        this.reconcileTimers.forEach(timer => timer.unref?.());
    }

    onStop(): void {
        this.reconcileTimers.forEach(timer => clearTimeout(timer));
        this.reconcileTimers = [];
    }

    /**
     * Whop announces changes by webhook, and one can be lost for good (this server down for longer than the retries).
     * So its view is read again a few times a day: purchases nobody applied, plans that ended or recovered, and replaced
     * subscriptions that could not be ended and would bill twice.
     */
    async reconcile(): Promise<void> {
        if (!isWhopBillingConfigured() || this.reconciling) {
            return;
        }
        this.reconciling = true;
        try {
            const readAt = unixSecondsNow();
            const recent = await fetchRecentWhopMemberships().catch(error => {
                this.warnReconcile('recent purchases', error);
                return [];
            });
            // Oldest first, as they were bought: each one replaces, and ends, the one before.
            for (const membership of [...recent].sort((left, right) => left.createdAt - right.createdAt)) {
                const { login, membershipId } = membership;
                if (!login || membership.status !== 'active' || (await this.store.getOrCreateAccount(login)).subscriptionId === membershipId) {
                    continue;
                }
                const account = await this.applyMembership(login, membership, readAt);
                if (account.subscriptionId && account.subscriptionId !== membershipId && membership.createdAt < (account.subscriptionStartedAt ?? 0)) {
                    // An older purchase nobody announced, already replaced by a newer one: it would bill next to it.
                    await this.store.setSubscriptionToEnd(login, membershipId, true);
                }
            }
            for (const account of await this.store.listSubscribedAccounts()) {
                try {
                    await this.reconcileAccount(account);
                } catch (error) {
                    this.warnReconcile(account.login, error);
                }
            }
        } finally {
            this.reconciling = false;
        }
    }

    protected async reconcileAccount(account: QaapBillingAccount): Promise<void> {
        for (const subscriptionId of account.subscriptionsToEnd ?? []) {
            await this.endSupersededSubscription(account.login, subscriptionId);
        }
        if (account.subscriptionId) {
            const readAt = unixSecondsNow();
            const membership = await fetchWhopMembership(account.subscriptionId);
            if (membership) {
                await this.applyMembership(account.login, membership, readAt);
            }
        }
    }

    protected warnReconcile(what: string, error: unknown): void {
        console.warn(`[qaap-billing] could not check ${what} with Whop:`, error instanceof Error ? error.message : String(error));
    }

    configure(app: Application): void {
        if (isQaapTenantBackendMode()) {
            return;
        }
        // Webhook must receive the raw body for signature verification.
        app.post(
            QAAP_BILLING_WEBHOOK_API_PATH,
            raw({ type: 'application/json' }),
            QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleWebhook(req, res)),
        );
        // An earlier global `json()` (upstream `@theia/filesystem`) would consume the stream before `raw()` runs.
        QaapExpressRouteOrder.moveLastRouteFirst(app, 'qaap-billing-webhook');
        app.use(json());
        app.get(QAAP_BILLING_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleGet(req, res)));
        app.get(QAAP_BILLING_DETAILS_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleDetails(req, res)));
        app.get(QAAP_BILLING_INVOICE_PDF_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleInvoicePdf(req, res)));
        app.post(QAAP_BILLING_CHECKOUT_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleCheckout(req, res)));
        app.post(QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleConfirmCheckout(req, res)));
        app.post(QAAP_BILLING_CANCEL_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleCancel(req, res)));
        app.post(QAAP_BILLING_DEV_ACTIVATE_API_PATH, QaapAsyncRoute.wrap('qaap-billing', (req, res) => this.handleDevActivate(req, res)));
    }

    protected billingSnapshot(login: string, account: Awaited<ReturnType<QaapBillingStore['getOrCreateAccount']>>): object {
        const checkoutEnabled = isWhopBillingConfigured();
        return {
            account,
            entitlements: entitlementsFor(account),
            catalog: {
                // Only what can be bought: without a plan there is no cloud to show it in.
                plans: QAAP_BILLING_PLANS.filter(plan => isQaapPaidPlanId(plan.id)),
            },
            checkout: {
                checkoutEnabled,
                devActivateEnabled: !checkoutEnabled && isBillingDevActivateEnabled(this.auth.isSkipAuthEnabled()),
                payablePlanIds: [...CHECKOUT_PLAN_IDS],
            },
        };
    }

    protected async handleGet(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        const account = await this.store.getOrCreateAccount(login);
        res.json(this.billingSnapshot(login, account));
    }

    /**
     * Used storage, renewal date, card on file and invoices for the signed-in user. Every id sent to Whop comes from the
     * user's own stored account, never from the request. Each part is read on its own: one the provider refuses
     * (for example an API key without the permission) is left out instead of failing the whole response.
     */
    protected async handleDetails(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        const account = await this.store.getOrCreateAccount(login);
        const details: QaapBillingDetails = {};
        const storageUsed = this.storageUsedBytes(login);
        if (isWhopBillingConfigured() && (account.subscriptionId || account.customerId)) {
            const subscriptionId = account.subscriptionId;
            const [membership, payments] = await Promise.all([
                subscriptionId ? this.readOptional('subscription', () => fetchWhopMembership(subscriptionId)) : undefined,
                this.readOptional('payments', () => fetchWhopPayments(this.paymentOwner(login, account))),
            ]);
            if (membership) {
                details.renewsAt = membership.renewsAt;
                details.endsAt = membership.endsAt;
                details.manageUrl = membership.manageUrl;
            }
            if (payments) {
                // The card of an ended subscription is charged no more.
                details.paymentMethod = subscriptionId ? payments.card : undefined;
                details.invoices = payments.payments.map(payment => ({
                    ...payment,
                    ...(payment.status === 'paid' || payment.status === 'refunded'
                        ? { pdfPath: `${QAAP_BILLING_INVOICE_PDF_API_PATH}?id=${encodeURIComponent(payment.id)}` } : {}),
                }));
            }
        }
        const storageUsedBytes = await storageUsed;
        if (storageUsedBytes) {
            details.storageUsedBytes = storageUsedBytes;
        }
        res.json(details);
    }

    /** The receipt of one payment, only when it is among the signed-in user's own. */
    protected async handleInvoicePdf(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        const id = typeof req.query.id === 'string' ? req.query.id : '';
        try {
            const account = await this.store.getOrCreateAccount(login);
            const own = id && isWhopBillingConfigured() ? (await fetchWhopPayments(this.paymentOwner(login, account))).payments : [];
            if (!own.some(payment => payment.id === id)) {
                res.status(404).json({ error: 'invoice_not_found' });
                return;
            }
            const pdf = await fetchWhopPaymentPdf(id);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="qaaq-${id}.pdf"`);
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.end(pdf);
        } catch (error) {
            console.warn('[qaap-billing] could not get a receipt:', error instanceof Error ? error.message : String(error));
            res.status(502).json({ error: 'invoice_unavailable' });
        }
    }

    protected paymentOwner(login: string, account: QaapBillingAccount): QaapWhopPaymentOwner {
        return { login, membershipId: account.subscriptionId, customerId: account.customerId };
    }

    /** Bytes the user's projects take on this server; `undefined` when there are none here or they are still being measured. */
    protected async storageUsedBytes(login: string): Promise<number | undefined> {
        if (!this.storage) {
            return undefined;
        }
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), STORAGE_USAGE_WAIT_MS); });
        try {
            return await Promise.race([this.storage.usageBytes(login), timeout]);
        } catch {
            return undefined;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Runs a read-only provider call; a failure is logged (message only) and answered with `undefined`. */
    protected async readOptional<T>(what: string, read: () => Promise<T>): Promise<T | undefined> {
        try {
            return await read();
        } catch (error) {
            console.warn(`[qaap-billing] could not read ${what}: ${error instanceof Error ? error.message : 'failed'}`);
            return undefined;
        }
    }

    protected async handleCheckout(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        const planIdRaw = typeof req.body?.planId === 'string' ? req.body.planId.trim() : '';
        if (!isQaapPaidPlanId(planIdRaw)) {
            res.status(400).json({ error: 'planId must be "starter" or "pro"' });
            return;
        }
        if (!isWhopBillingConfigured()) {
            res.status(503).json({
                error: 'checkout_not_configured',
                message: 'Whop billing is not configured. Set WHOP_API_KEY, WHOP_ACCOUNT_ID, WHOP_VARIANT_STARTER_MONTHLY and WHOP_VARIANT_PRO_MONTHLY.',
                devActivateEnabled: isBillingDevActivateEnabled(this.auth.isSkipAuthEnabled()),
            });
            return;
        }
        const current = await this.store.getOrCreateAccount(login);
        if (current.planId === planIdRaw && this.isPayingSubscription(current)) {
            // Re-buying the plan already paid for would create a second subscription that bills alongside it.
            res.status(409).json({ error: 'already_subscribed' });
            return;
        }
        const origin = resolveBillingPublicOrigin(
            typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
            typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        );
        if (!origin) {
            res.status(503).json({
                error: 'public_url_not_configured',
                message: 'Set QAAP_PUBLIC_URL to the public https origin before enabling checkout.',
            });
            return;
        }
        try {
            const checkout = await createWhopSubscriptionCheckout({ login, planId: planIdRaw, origin });
            res.json({ url: checkout.url, checkoutId: checkout.id });
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Checkout failed';
            if (error instanceof WhopApiError && error.code === 'checkout_not_configured') {
                res.status(503).json({ error: 'checkout_not_configured', message });
                return;
            }
            res.status(500).json({ error: 'checkout_failed', message });
        }
    }

    /**
     * After the hosted checkout returns with `?checkout=<id>`, the browser confirms it so the plan updates without waiting
     * for the webhook. The purchase must carry this login, stamped by this server when the checkout was created.
     */
    protected async handleConfirmCheckout(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        if (!isWhopBillingConfigured()) {
            res.status(503).json({ error: 'checkout_not_configured' });
            return;
        }
        const checkoutId = typeof req.body?.checkoutId === 'string' ? req.body.checkoutId.trim() : '';
        if (!CHECKOUT_ID_PATTERN.test(checkoutId)) {
            res.status(400).json({ error: 'checkoutId_required' });
            return;
        }
        try {
            // Captured before the provider reads: a webhook that fetched an older state and applies later is stale.
            const readAt = unixSecondsNow();
            const membership = await findWhopMembershipByCheckout(checkoutId);
            if (!membership || membership.status === 'pending') {
                res.status(409).json({ error: 'checkout_not_complete' });
                return;
            }
            if (membership.login !== login) {
                res.status(403).json({ error: 'session_login_mismatch' });
                return;
            }
            const account = await this.applyMembership(login, membership, readAt);
            res.json(this.billingSnapshot(login, account));
        } catch (error) {
            const message = error instanceof Error ? error.message : 'confirm_failed';
            res.status(500).json({ error: 'confirm_failed', message });
        }
    }

    /** Stops the renewal of the signed-in account's subscription; the plan stays until the paid period ends. */
    protected async handleCancel(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        if (!isWhopBillingConfigured()) {
            res.status(503).json({ error: 'checkout_not_configured' });
            return;
        }
        const current = await this.store.getOrCreateAccount(login);
        if (!current.subscriptionId) {
            res.status(404).json({ error: 'no_subscription' });
            return;
        }
        try {
            await cancelWhopMembershipAtPeriodEnd(current.subscriptionId);
            const readAt = unixSecondsNow();
            const membership = await fetchWhopMembership(current.subscriptionId);
            const account = membership ? await this.applyMembership(login, membership, readAt) : current;
            res.json(this.billingSnapshot(login, account));
        } catch (error) {
            const message = error instanceof Error ? error.message : 'cancel_failed';
            res.status(502).json({ error: 'cancel_failed', message });
        }
    }

    protected async handleDevActivate(req: Request, res: Response): Promise<void> {
        const login = this.requireLogin(req, res);
        if (!login) {
            return;
        }
        if (isWhopBillingConfigured() || !isBillingDevActivateEnabled(this.auth.isSkipAuthEnabled())) {
            res.status(403).json({ error: 'dev_activate_disabled' });
            return;
        }
        const planIdRaw = typeof req.body?.planId === 'string' ? req.body.planId.trim() : '';
        if (!isQaapBillingPlanId(planIdRaw)) {
            res.status(400).json({ error: 'planId must be "free", "starter" or "pro"' });
            return;
        }
        const account = await this.store.setPlan(
            login,
            planIdRaw,
            planIdRaw !== 'pro' ? { clearSubscription: true } : undefined,
        );
        res.json({
            account,
            entitlements: entitlementsFor(account),
        });
    }

    protected async handleWebhook(req: Request, res: Response): Promise<void> {
        const webhookSecret = process.env.WHOP_WEBHOOK_SECRET?.trim();
        if (!webhookSecret) {
            res.status(503).json({ error: 'webhook_not_configured' });
            return;
        }
        if (!Buffer.isBuffer(req.body)) {
            // Another parser consumed the stream first: the signed bytes are gone, so nothing can be verified.
            res.status(400).json({ error: 'webhook_body_unavailable' });
            return;
        }
        let event: QaapWhopWebhookEvent;
        try {
            event = verifyWhopWebhook(req.body, req.headers, webhookSecret);
        } catch {
            res.status(400).json({ error: 'invalid_signature' });
            return;
        }

        const eventId = typeof event.id === 'string' && event.id ? event.id : undefined;
        if (eventId && this.billingEventsInFlight.has(eventId)) {
            // The first delivery may still fail: answer non-2xx so the provider retries instead of dropping it.
            res.status(409).json({ error: 'event_in_progress' });
            return;
        }
        if (eventId && await this.store.hasProcessedBillingEvent(eventId)) {
            res.json({ received: true, duplicate: true });
            return;
        }
        if (eventId) {
            this.billingEventsInFlight.add(eventId);
        }
        try {
            await this.applyWhopEvent(event);
            if (eventId) {
                // Only after success: a failed delivery must stay retryable.
                await this.store.markBillingEventProcessed(eventId);
            }
            res.json({ received: true });
        } catch (error) {
            const message = error instanceof Error ? error.message : 'webhook_failed';
            res.status(500).json({ error: message });
        } finally {
            if (eventId) {
                this.billingEventsInFlight.delete(eventId);
            }
        }
    }

    /**
     * The event only says which membership to look at: deliveries repeat and arrive out of order, so the membership is read
     * again and its current state applied. One without our login was not bought through this server's checkout.
     */
    protected async applyWhopEvent(event: QaapWhopWebhookEvent): Promise<void> {
        const membershipId = whopMembershipIdFromEvent(event);
        if (!membershipId) {
            return;
        }
        const readAt = unixSecondsNow();
        const membership = await fetchWhopMembership(membershipId);
        const login = membership?.login ?? (membership ? await this.store.findLoginBySubscription(membership.membershipId) : undefined);
        if (membership && login) {
            await this.applyMembership(login, membership, readAt);
        }
    }

    /** Applies what Whop said about a membership, and ends the one it replaced. */
    protected async applyMembership(login: string, membership: QaapWhopMembershipState, readAt: number): Promise<QaapBillingAccount> {
        const previous = await this.store.getOrCreateAccount(login);
        const update: QaapBillingSubscriptionUpdate = {
            status: membership.status,
            planId: membership.planId,
            subscriptionId: membership.membershipId,
            subscriptionStartedAt: membership.createdAt,
            customerId: membership.customerId,
            eventCreated: readAt,
        };
        const result = await this.store.applySubscription(login, update);
        await this.cancelSupersededSubscription(previous, result, membership.status);
        return result.account;
    }

    /** Tenant backend: takes the plan the control plane signed for this user (see the class comment). */
    protected adoptAssertedPlan(request: http.IncomingMessage): void {
        const header = request.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER];
        const login = process.env[QAAP_TENANT_LOGIN_ENV];
        const payload = verifyQaapTenantBackendAssertion(Array.isArray(header) ? header[0] : header, process.env[QAAP_TENANT_BACKEND_SECRET_ENV], login);
        if (payload?.planId && isQaapBillingPlanId(payload.planId)) {
            this.store.adoptControlPlanePlan(payload.tenantLogin, payload.planId).catch(error =>
                console.warn('[qaap-billing] could not take the plan from the control plane:', error instanceof Error ? error.message : String(error)));
        }
    }

    protected isPayingSubscription(account: QaapBillingAccount): boolean {
        return !!account.subscriptionId
            && account.subscriptionStatus !== undefined
            && PAYING_SUBSCRIPTION_STATUSES.includes(account.subscriptionStatus);
    }

    /**
     * Cancels the subscription the account paid for before a new one took over. Runs only after the new
     * subscription is applied and active, so a failed cancel leaves the new plan in place: it is logged, tried
     * again by {@link reconcile}, and the caller still succeeds. Whop's later event about the old subscription is ignored by the store.
     */
    protected async cancelSupersededSubscription(
        previous: QaapBillingAccount,
        result: { readonly applied: boolean; readonly account: QaapBillingAccount },
        status: QaapBillingSubscriptionStatus,
    ): Promise<void> {
        const supersededId = previous.subscriptionId;
        if (!result.applied || status !== 'active' || !supersededId || !this.isPayingSubscription(previous)
            || !result.account.subscriptionId || result.account.subscriptionId === supersededId) {
            return;
        }
        // Written first: a restart in between must not leave the user paying for both.
        await this.store.setSubscriptionToEnd(result.account.login, supersededId, true);
        await this.endSupersededSubscription(result.account.login, supersededId);
    }

    protected async endSupersededSubscription(login: string, supersededId: string): Promise<void> {
        try {
            const membership = await fetchWhopMembership(supersededId);
            if (membership?.status !== 'canceled') {
                await cancelWhopMembershipNow(supersededId);
            }
            await this.store.setSubscriptionToEnd(login, supersededId, false);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'cancel_failed';
            console.warn(`[qaap-billing] could not cancel superseded subscription ${supersededId}: ${message}`);
        }
    }

    protected requireLogin(req: Request, res: Response): string | undefined {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return undefined;
        }
        const login = this.auth.resolveUserLogin(ctx);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return undefined;
        }
        return login;
    }
}
