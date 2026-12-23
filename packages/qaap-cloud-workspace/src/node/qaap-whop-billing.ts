// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import {
    isQaapPaidPlanId,
    type QaapPaidPlanId,
    type QaapBillingSubscriptionStatus,
} from '../common/qaap-billing-plans';
import { isQaapHostedOrTenantBackendRuntime } from './qaap-docker-control-plane';

/** The checkout waits for these calls: fail fast instead of holding the browser request open. */
const WHOP_REQUEST_TIMEOUT_MS = 20_000;
/** Dated API contract (https://docs.whop.com/developer/api/versioning): field names below follow it, whatever the key's own pin. */
export const WHOP_API_VERSION_DATE = '2026-12-16-2';
/** Webhook deliveries older or further in the future than this are rejected (replay protection). */
const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;
const WHOP_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;
/** How far back a returning buyer's membership is looked for. */
/** 100 objects each: a bound for a cursor that never ends, far above a day of sales or the payments of one buyer. */
const MAX_LIST_PAGES = 50;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const CHECKOUT_LOOKUP_MS = 24 * 60 * 60 * 1000;
const MAX_PAYMENTS = 12;

/** Error from a Whop API call. The message comes from Whop; the API key is never included. */
export class WhopApiError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
        super(message);
        this.name = 'WhopApiError';
    }
}

export type QaapWebhookHeaders = Readonly<Record<string, string | string[] | undefined>>;

export interface QaapWhopWebhookEvent {
    readonly id?: string;
    readonly type?: string;
    readonly data?: Record<string, unknown> | null;
}

/** A Whop membership (its word for a subscription) as Qaap reads it. */
export interface QaapWhopMembershipState {
    readonly membershipId: string;
    readonly status: QaapBillingSubscriptionStatus;
    /** Plan of the variant the membership bills, or the one stamped at checkout (a price replaced since then). */
    readonly planId?: QaapPaidPlanId;
    /** Login stamped in the checkout metadata by this server; absent for a membership bought any other way. */
    readonly login?: string;
    /** Checkout it came from: the id this server put in the return URL. */
    readonly checkoutId?: string;
    readonly customerId?: string;
    /** Unix seconds. */
    readonly createdAt: number;
    /** ISO date of the next renewal; absent once the cancellation is scheduled. */
    readonly renewsAt?: string;
    /** ISO date the paid period ends, when the subscription will not renew. */
    readonly endsAt?: string;
    /** Whop's billing page of this membership: card, receipts and cancellation. */
    readonly manageUrl?: string;
}

/** Card of the last payment. Only the fields Whop reports; nothing is inferred. */
export interface QaapWhopCardSummary {
    readonly brand?: string;
    readonly last4: string;
    readonly expiryMonth?: number;
    readonly expiryYear?: number;
}

export interface QaapWhopPaymentSummary {
    readonly id: string;
    /** ISO date the payment was made or created. */
    readonly date: string;
    readonly totalAmount: number;
    /** ISO 4217 code, upper case. */
    readonly currency: string;
    /** `paid`, `unpaid`, `refunded` or `void`. */
    readonly status: string;
    /** Tax included in `totalAmount`, in the same currency. */
    readonly taxAmount?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
    const value = record?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numericField(record: Record<string, unknown> | undefined, key: string): number | undefined {
    const value = record?.[key];
    const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
}

function listOf(body: Record<string, unknown>): Record<string, unknown>[] {
    return Array.isArray(body.data)
        ? (body.data as unknown[]).map(asRecord).filter((item): item is Record<string, unknown> => !!item)
        : [];
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

/** `WHOP_ENV=prod` selects the API that moves real money; anything else is the sandbox. */
export function whopApiBase(env: NodeJS.ProcessEnv = process.env): string {
    return /^prod(uction)?$/i.test(env.WHOP_ENV?.trim() ?? '')
        ? 'https://api.whop.com/api/v1'
        : 'https://sandbox-api.whop.com/api/v1';
}

function whopApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.WHOP_API_KEY?.trim() || undefined;
}

/** The Whop business that sells the plans (`biz_…`). */
export function whopAccountId(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.WHOP_ACCOUNT_ID?.trim() || undefined;
}

/** The monthly price of a plan: a Whop variant id (`plan_…`). */
export function whopVariantForPlan(planId: QaapPaidPlanId, env: NodeJS.ProcessEnv = process.env): string | undefined {
    return (planId === 'pro' ? env.WHOP_VARIANT_PRO_MONTHLY : env.WHOP_VARIANT_STARTER_MONTHLY)?.trim() || undefined;
}

export function planForWhopVariant(variantId: string | undefined, env: NodeJS.ProcessEnv = process.env): QaapPaidPlanId | undefined {
    if (!variantId) {
        return undefined;
    }
    return (['pro', 'starter'] as const).find(planId => whopVariantForPlan(planId, env) === variantId);
}

/** Checkout needs the API key, the business and a monthly price for each paid plan. */
export function isWhopBillingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
    return Boolean(whopApiKey(env) && whopAccountId(env) && whopVariantForPlan('starter', env) && whopVariantForPlan('pro', env));
}

/**
 * Local-only plan switch when Whop is not configured (skip-auth or QAAP_BILLING_DEV_CHECKOUT).
 * Never in a production/hosted runtime or a tenant backend: there it would hand out paid plans for free. Pass
 * `QaapGithubAuthGuard.isSkipAuthEnabled()`, which already refuses skip-auth in production,
 * rather than reading QAAP_SKIP_AUTH here.
 */
export function isBillingDevActivateEnabled(skipAuthEnabled: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
    if (isQaapHostedOrTenantBackendRuntime(env)) {
        return false;
    }
    return skipAuthEnabled || env.QAAP_BILLING_DEV_CHECKOUT === '1' || env.QAAP_BILLING_DEV_CHECKOUT === 'true';
}

/**
 * Origin for the Checkout return URLs. A hosted or tenant runtime only trusts `QAAP_PUBLIC_URL`
 * and answers `undefined` without it: the request's `Origin`/`Referer` are client-controlled and would
 * let a caller send the paid redirect anywhere. Local development keeps the request fallbacks.
 */
export function resolveBillingPublicOrigin(
    reqOrigin: string | undefined,
    reqReferer: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
): string | undefined {
    const publicUrl = env.QAAP_PUBLIC_URL?.trim();
    if (publicUrl) {
        return publicUrl.replace(/\/$/, '');
    }
    if (isQaapHostedOrTenantBackendRuntime(env)) {
        return undefined;
    }
    const configured = env.THEIA_HOST?.trim();
    if (configured) {
        return configured.replace(/\/$/, '');
    }
    if (reqOrigin?.trim()) {
        return reqOrigin.trim().replace(/\/$/, '');
    }
    if (reqReferer?.trim()) {
        try {
            return new URL(reqReferer).origin;
        } catch {
            /* fall through */
        }
    }
    return 'http://localhost:3000';
}

// ---------------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------------

async function whopRequest(method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object): Promise<Record<string, unknown>> {
    const apiKey = whopApiKey();
    if (!apiKey) {
        throw new WhopApiError('Whop billing is not configured', 503, 'checkout_not_configured');
    }
    const response = await fetch(`${whopApiBase()}${path}`, {
        method,
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'Api-Version-Date': WHOP_API_VERSION_DATE,
            ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(WHOP_REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
        body = asRecord(JSON.parse(text)) ?? {};
    } catch {
        // An empty or non-JSON answer: the status says enough.
    }
    if (!response.ok) {
        const error = asRecord(body.error);
        throw new WhopApiError(
            stringField(error, 'message') ?? stringField(body, 'message') ?? `Whop request failed with status ${response.status}`,
            response.status,
            stringField(error, 'code') ?? stringField(error, 'type'),
        );
    }
    return body;
}

function assertWhopId(id: string): string {
    const trimmed = id.trim();
    if (!WHOP_ID_PATTERN.test(trimmed)) {
        throw new WhopApiError('Invalid Whop object id', 400, 'invalid_id');
    }
    return trimmed;
}

/** Only https pages on Whop's own domain are ever handed to the browser. */
export function safeWhopUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    try {
        const url = new URL(value.trim());
        const host = url.hostname.toLowerCase();
        return url.protocol === 'https:' && (host === 'whop.com' || host.endsWith('.whop.com')) ? url.toString() : undefined;
    } catch {
        return undefined;
    }
}

// ---------------------------------------------------------------------------------------------
// Checkout and memberships
// ---------------------------------------------------------------------------------------------

/**
 * Creates Whop's hosted checkout for a plan. Whop copies `metadata` to the membership and its payments, so the login
 * stamped here (never one sent by a browser) is what later says whose subscription it is. `id` is ours: it travels in
 * the return URL and in the metadata, so the returning browser can point at its own purchase.
 */
export async function createWhopSubscriptionCheckout(options: {
    readonly login: string;
    readonly planId: QaapPaidPlanId;
    readonly origin: string;
}): Promise<{ readonly id: string; readonly url: string }> {
    const variantId = whopVariantForPlan(options.planId);
    const accountId = whopAccountId();
    if (!variantId || !accountId) {
        throw new WhopApiError(`Missing Whop price for plan ${options.planId}`, 503, 'checkout_not_configured');
    }
    const id = crypto.randomUUID();
    const body = await whopRequest('POST', '/checkout_configurations', {
        account_id: accountId,
        variant_id: variantId,
        metadata: { qaapLogin: options.login, planId: options.planId, qaapCheckout: id },
        redirect_url: `${options.origin}/?qaapBilling=success&plan=${options.planId}&checkout=${id}`,
    });
    const url = safeWhopUrl(body.purchase_url);
    if (!url) {
        throw new WhopApiError('The Whop checkout has no purchase page', 502);
    }
    return { id, url };
}

/** Whop membership status → Qaap status. An unknown one is `pending`, which never changes the plan. */
export function whopMembershipStatus(status: unknown): QaapBillingSubscriptionStatus {
    switch (typeof status === 'string' ? status.trim().toLowerCase() : '') {
        case 'active':
        case 'trialing':
            return 'active';
        case 'past_due':
        case 'unresolved':
            return 'past_due';
        case 'canceled':
        case 'expired':
        case 'completed':
            return 'canceled';
        default:
            return 'pending';
    }
}

export function mapWhopMembership(raw: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): QaapWhopMembershipState {
    const membershipId = stringField(raw, 'id');
    if (!membershipId) {
        throw new WhopApiError('The Whop membership has no id', 502);
    }
    const metadata = asRecord(raw.metadata);
    const stampedPlan = stringField(metadata, 'planId');
    const planId = planForWhopVariant(stringField(raw, 'variant_id'), env)
        ?? (stampedPlan && isQaapPaidPlanId(stampedPlan) ? stampedPlan : undefined);
    const createdAt = Date.parse(stringField(raw, 'created_at') ?? '');
    const periodEnd = isoDate(stringField(raw, 'current_period_end'));
    const endsAt = isoDate(stringField(raw, 'cancels_at')) ?? (raw.cancel_at_period_end === true ? periodEnd : undefined);
    return {
        membershipId,
        status: whopMembershipStatus(raw.status),
        planId,
        login: stringField(metadata, 'qaapLogin'),
        checkoutId: stringField(metadata, 'qaapCheckout'),
        customerId: stringField(raw, 'user_id'),
        createdAt: Number.isFinite(createdAt) ? Math.floor(createdAt / 1000) : 0,
        renewsAt: endsAt ? undefined : periodEnd,
        endsAt,
        manageUrl: safeWhopUrl(raw.manage_url),
    };
}

function isoDate(value: string | undefined): string | undefined {
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/** `undefined` for a membership of another business the key can also read: it says nothing about a Qaap plan. */
function ownMembership(raw: Record<string, unknown>): QaapWhopMembershipState | undefined {
    const account = stringField(asRecord(raw.account), 'id');
    return account !== undefined && account === whopAccountId() ? mapWhopMembership(raw) : undefined;
}

/** Reads the membership itself: the source of truth for webhooks, returns and cancellations. */
export async function fetchWhopMembership(membershipId: string): Promise<QaapWhopMembershipState | undefined> {
    return ownMembership(await whopRequest('GET', `/memberships/${encodeURIComponent(assertWhopId(membershipId))}`));
}

/** Every page of a list. */
async function whopListAll(path: string, query: URLSearchParams): Promise<Record<string, unknown>[]> {
    const found: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const body = await whopRequest('GET', `${path}?${query}`);
        found.push(...listOf(body));
        const pageInfo = asRecord(body.page_info);
        const next = pageInfo?.has_next_page === true ? stringField(pageInfo, 'end_cursor') : undefined;
        if (!next || next === query.get('after')) {
            break;
        }
        query.set('after', next);
    }
    return found;
}

/** The memberships of this business created in the last days, newest first. */
export async function fetchRecentWhopMemberships(now = Date.now()): Promise<QaapWhopMembershipState[]> {
    const query = new URLSearchParams({
        account_id: whopAccountId() ?? '',
        created_after: new Date(now - CHECKOUT_LOOKUP_MS).toISOString(),
        direction: 'desc',
        first: '100',
    });
    return (await whopListAll('/memberships', query))
        .map(ownMembership)
        .filter((membership): membership is QaapWhopMembershipState => membership !== undefined);
}

/** The membership bought through the checkout `checkoutId` (see {@link createWhopSubscriptionCheckout}), once it exists. */
export async function findWhopMembershipByCheckout(checkoutId: string, now = Date.now()): Promise<QaapWhopMembershipState | undefined> {
    return (await fetchRecentWhopMemberships(now)).find(membership => membership.checkoutId === checkoutId);
}

/** Stops the renewal; the buyer keeps what they paid for until the period ends. */
export async function cancelWhopMembershipAtPeriodEnd(membershipId: string): Promise<void> {
    await whopRequest('PATCH', `/memberships/${encodeURIComponent(assertWhopId(membershipId))}`, { cancel_at_period_end: true });
}

/** Ends a membership at once: only for one that a newer subscription of the same account replaced. */
export async function cancelWhopMembershipNow(membershipId: string): Promise<void> {
    await whopRequest('POST', `/memberships/${encodeURIComponent(assertWhopId(membershipId))}/cancel`, {});
}

// ---------------------------------------------------------------------------------------------
// Payments of one membership (read only)
// ---------------------------------------------------------------------------------------------

/** Whose payments to read: ids of the signed-in user's own billing account, never from the request. */
export interface QaapWhopPaymentOwner {
    readonly login: string;
    readonly membershipId?: string;
    /** Whop's id of the buyer. One buyer can pay for several Qaap accounts. */
    readonly customerId?: string;
}

export function mapWhopPayments(body: Record<string, unknown>, owner: QaapWhopPaymentOwner): { card?: QaapWhopCardSummary; payments: QaapWhopPaymentSummary[] } {
    const payments: QaapWhopPaymentSummary[] = [];
    let card: QaapWhopCardSummary | undefined;
    for (const item of listOf(body)) {
        // What the card was charged, in the buyer's currency; `total` is the same in the price's currency.
        const charged = asRecord(item.amount_charged);
        const total = numericField(charged, 'amount') ? charged : asRecord(item.total);
        const id = stringField(item, 'id');
        const currency = (stringField(total, 'currency') ?? stringField(item, 'currency'))?.toUpperCase();
        const totalAmount = numericField(total, 'amount');
        const date = isoDate(stringField(item, 'paid_at') ?? stringField(item, 'created_at'));
        const own = (owner.membershipId !== undefined && stringField(item, 'membership_id') === owner.membershipId)
            || stringField(asRecord(item.metadata), 'qaapLogin') === owner.login;
        if (!id || !own || !currency || !/^[A-Z]{3}$/.test(currency) || totalAmount === undefined || !date) {
            continue;
        }
        const status = whopPaymentStatus(item);
        if (!status) {
            continue;
        }
        const taxes = asRecord(item.tax);
        const tax = [asRecord(taxes?.charged_amount), asRecord(taxes?.amount)].find(entry => stringField(entry, 'currency')?.toUpperCase() === currency);
        const taxAmount = numericField(tax, 'amount');
        payments.push({ id, date, totalAmount, currency, status, ...(taxAmount ? { taxAmount } : {}) });
        card ??= status === 'paid' ? cardSummary(asRecord(asRecord(item.payment_instrument)?.card)) : undefined;
    }
    return { card, payments: payments.sort((left, right) => right.date.localeCompare(left.date)).slice(0, MAX_PAYMENTS) };
}

/** `undefined` for a payment that never came to anything (a draft). */
function whopPaymentStatus(item: Record<string, unknown>): string | undefined {
    if (stringField(item, 'refunded_at')) {
        return 'refunded';
    }
    switch (stringField(item, 'status')) {
        case 'paid':
            return 'paid';
        case 'void':
            return 'void';
        case 'open':
        case 'pending':
        case 'unresolved':
        case 'uncollectible':
            return 'unpaid';
        default:
            return undefined;
    }
}

function cardSummary(card: Record<string, unknown> | undefined): QaapWhopCardSummary | undefined {
    const last4 = stringField(card, 'last4');
    if (!last4 || !/^\d{4}$/.test(last4)) {
        return undefined;
    }
    return {
        brand: stringField(card, 'brand'),
        last4,
        expiryMonth: numericField(card, 'exp_month'),
        expiryYear: numericField(card, 'exp_year'),
    };
}

/** Every payment of the owner, those of an earlier plan included. */
export async function fetchWhopPayments(owner: QaapWhopPaymentOwner): Promise<{ card?: QaapWhopCardSummary; payments: QaapWhopPaymentSummary[] }> {
    const query = new URLSearchParams({ account_id: whopAccountId() ?? '', first: '100', direction: 'desc' });
    if (owner.customerId) {
        query.set('user_id', assertWhopId(owner.customerId));
    } else if (owner.membershipId) {
        query.set('membership_id', assertWhopId(owner.membershipId));
    } else {
        return { payments: [] };
    }
    // All of them: the newest ones may belong to another Qaap account the same buyer pays for.
    return mapWhopPayments({ data: await whopListAll('/payments', query) }, owner);
}

/** The receipt of a payment. The caller has checked whose payment it is. */
export async function fetchWhopPaymentPdf(paymentId: string): Promise<Buffer> {
    const body = await whopRequest('POST', `/payments/${encodeURIComponent(assertWhopId(paymentId))}/generate_pdf`, {});
    const address = new URL(stringField(body, 'url') ?? '');
    if (address.protocol !== 'https:' || !/(^|\.)(whop\.com|amazonaws\.com)$/.test(address.hostname)) {
        throw new WhopApiError('Unexpected address for the Whop receipt', 502);
    }
    const response = await fetch(address, { redirect: 'error', signal: AbortSignal.timeout(WHOP_REQUEST_TIMEOUT_MS) });
    const pdf = Buffer.from(await response.arrayBuffer());
    if (!response.ok || pdf.length > MAX_PDF_BYTES || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        throw new WhopApiError(`The Whop receipt could not be read (${response.status})`, 502);
    }
    return pdf;
}

// ---------------------------------------------------------------------------------------------
// Webhooks (https://docs.whop.com/developer/guides/webhooks)
// ---------------------------------------------------------------------------------------------

function headerValue(headers: QaapWebhookHeaders, name: string): string | undefined {
    const value = headers[name];
    return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
}

/**
 * Verifies the Standard Webhooks signature, base64 HMAC-SHA256 of `{webhook-id}.{webhook-timestamp}.{raw body}`, and
 * parses the body. The key is the whole `ws_…` secret as text: Whop does not base64-encode it. Throws on any failure.
 */
export function verifyWhopWebhook(rawBody: Buffer, headers: QaapWebhookHeaders, secret: string, now = Date.now()): QaapWhopWebhookEvent {
    const id = headerValue(headers, 'webhook-id');
    const timestamp = headerValue(headers, 'webhook-timestamp');
    const signatures = headerValue(headers, 'webhook-signature');
    if (!secret || !id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp)) {
        throw new Error('Invalid Whop webhook signature');
    }
    if (Math.abs(now / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) {
        throw new Error('Whop webhook timestamp outside tolerance');
    }
    const expected = crypto.createHmac('sha256', secret).update(`${id}.${timestamp}.`, 'utf8').update(rawBody).digest();
    // Several space-separated signatures may come while a secret is being rotated.
    const valid = signatures.split(/\s+/).some(entry => {
        const provided = entry.startsWith('v1,') ? Buffer.from(entry.slice(3), 'base64') : undefined;
        return provided?.length === expected.length && crypto.timingSafeEqual(provided, expected);
    });
    if (!valid) {
        throw new Error('Invalid Whop webhook signature');
    }
    // The signed header names the delivery: the same on every retry, and the body cannot contradict it.
    return { ...JSON.parse(rawBody.toString('utf8')) as QaapWhopWebhookEvent, id };
}

/** Membership an event is about: a `membership.*` object itself, or the one a `payment.*` belongs to. */
export function whopMembershipIdFromEvent(event: QaapWhopWebhookEvent): string | undefined {
    const data = asRecord(event.data);
    if (event.type?.startsWith('membership.')) {
        return stringField(data, 'id');
    }
    return event.type?.startsWith('payment.') ? stringField(data, 'membership_id') : undefined;
}
