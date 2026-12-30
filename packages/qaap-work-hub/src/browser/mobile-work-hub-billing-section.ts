// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { QAAP_BILLING_INVOICE_PDF_API_PATH } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import type {
    QaapBillingApiResponse,
    QaapBillingCardSummary,
    QaapBillingDetailsResponse,
    QaapBillingInvoiceSummary,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { rememberQaapAccountBillingPlanId } from './qaap-workbench-account-menu';

export interface MobileWorkHubBillingSectionOptions {
    /** The billing snapshot (plan, catalog, checkout availability); `undefined` when the server cannot answer. */
    readonly loadBilling: () => Promise<QaapBillingApiResponse | undefined>;
    /** Renewal date, card on file and invoices; `undefined` (or a missing part) hides that block. */
    readonly loadDetails: () => Promise<QaapBillingDetailsResponse | undefined>;
    /** Cancels the subscription of the signed-in account. */
    readonly cancel: () => Promise<unknown>;
    /** Asks the user to confirm the cancellation; resolves true to go ahead. */
    readonly confirmCancel: (planName: string) => Promise<boolean>;
    /** Draws the plan picker (the plans with their checkout buttons) into `host`. */
    readonly renderPlanPicker: (host: HTMLElement, data: QaapBillingApiResponse) => void;
    /** Opens a document in a new tab; defaults to `window.open` with `noopener`. */
    readonly openUrl?: (url: string) => void;
    readonly errorMessage?: (error: unknown) => string;
}

const BYTES_PER_GB = 1024 ** 3;
/** From this share of the plan's space on, the bar changes color. */
const STORAGE_ALMOST_FULL = 0.9;

/** Subscription states that still bill the account (the ones the backend keeps a plan for). */
const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = ['active', 'past_due'];

/** Only https pages on Whop's domain are ever opened from here. */
export function isMobileWorkHubBillingPageUrl(value: string | undefined): value is string {
    if (!value) {
        return false;
    }
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase();
        return url.protocol === 'https:' && (host === 'whop.com' || host.endsWith('.whop.com'));
    } catch {
        return false;
    }
}

function locale(): string {
    return nls.locale ?? nls.defaultLocale;
}

/** Formats an amount in the invoice's own currency; an unknown currency code falls back to "12.00 XYZ". */
export function formatMobileWorkHubBillingAmount(amount: number, currency: string): string {
    try {
        return new Intl.NumberFormat(locale(), { style: 'currency', currency }).format(amount);
    } catch {
        return `${new Intl.NumberFormat(locale(), { minimumFractionDigits: 2 }).format(amount)} ${currency}`;
    }
}

function formatDate(iso: string): string | undefined {
    const time = Date.parse(iso);
    return Number.isFinite(time)
        ? new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(new Date(time))
        : undefined;
}

function capitalize(value: string): string {
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function brandLabel(brand: string | undefined): string {
    switch (brand?.toLowerCase()) {
        case undefined:
        case '':
            return nls.localize('qaap/billingSection/card', 'Card');
        case 'amex':
        case 'american express':
            return 'American Express';
        case 'mastercard':
            return 'Mastercard';
        case 'visa':
            return 'Visa';
        default:
            return capitalize(brand!.toLowerCase());
    }
}

export function planLabel(planId: string): string {
    switch (planId) {
        case 'pro':
            return nls.localize('qaap/billingSection/planPro', 'Pro');
        default:
            return nls.localize('qaap/billingSection/planStarter', 'Starter');
    }
}

function statusLabel(status: string): string {
    switch (status) {
        case 'paid':
            return nls.localize('qaap/billingSection/statusPaid', 'Paid');
        case 'unpaid':
            return nls.localize('qaap/billingSection/statusUnpaid', 'Unpaid');
        case 'overdue':
            return nls.localize('qaap/billingSection/statusOverdue', 'Overdue');
        case 'void':
            return nls.localize('qaap/billingSection/statusVoid', 'Void');
        default:
            return capitalize(status.replace(/_/g, ' '));
    }
}

/**
 * Settings → Billing (Account group). Shows only what the backend reports: the plan and, while a subscription is
 * live, its renewal date; the card on file and the invoices when Whop can supply them (each block is left out
 * otherwise); "Change plan" (the plan picker) where checkout is available; and "Cancel plan" for a live subscription,
 * behind a confirmation. Without a billing backend it says so instead of showing empty blocks.
 *
 * Every text that comes from the backend is inserted with `textContent`; links are only set for https Whop URLs.
 */
export class MobileWorkHubBillingSection implements Disposable {

    readonly node: HTMLElement;

    protected loadToken = 0;
    protected disposed = false;
    protected cancelBusy = false;

    constructor(protected readonly options: MobileWorkHubBillingSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-billing';
        this.node.setAttribute('aria-label', nls.localize('qaap/billingSection/title', 'Billing'));
    }

    async show(): Promise<void> {
        const token = ++this.loadToken;
        this.node.replaceChildren(this.createStatus(nls.localize('qaap/billingSection/loading', 'Loading billing…')));
        const [data, details] = await Promise.all([
            this.options.loadBilling().catch(() => undefined),
            this.options.loadDetails().catch(() => undefined),
        ]);
        if (this.disposed || token !== this.loadToken) {
            return;
        }
        if (!data) {
            this.node.replaceChildren(this.createStatus(nls.localize(
                'qaap/billingSection/unavailable',
                "Billing isn't available on this server.",
            )));
            return;
        }
        // The account menu label follows the plan the account is on, as the Billing sheet did on every open.
        rememberQaapAccountBillingPlanId(data.entitlements.planId);
        this.render(data, details ?? {});
    }

    dispose(): void {
        this.disposed = true;
        this.loadToken++;
        this.node.replaceChildren();
    }

    protected render(data: QaapBillingApiResponse, details: QaapBillingDetailsResponse): void {
        const blocks: HTMLElement[] = [this.createPlanBlock(data, details)];
        const card = this.createPaymentBlock(details.paymentMethod, details.manageUrl);
        if (card) {
            blocks.push(card);
        }
        const invoices = this.createInvoicesBlock(details.invoices);
        if (invoices) {
            blocks.push(invoices);
        }
        // Nothing left to cancel once the end is scheduled.
        const cancel = details.endsAt ? undefined : this.createCancelBlock(data);
        if (cancel) {
            blocks.push(cancel);
        }
        this.node.replaceChildren(...blocks);
    }

    protected createStatus(text: string): HTMLElement {
        const status = document.createElement('p');
        status.className = 'qaap-billing-status';
        status.setAttribute('role', 'status');
        status.textContent = text;
        return status;
    }

    protected createHeading(text: string): HTMLElement {
        const heading = document.createElement('h3');
        heading.className = 'qaap-billing-heading';
        heading.textContent = text;
        return heading;
    }

    protected createBlock(heading: string | undefined, ...children: HTMLElement[]): HTMLElement {
        const block = document.createElement('div');
        block.className = 'qaap-billing-block';
        if (heading) {
            block.append(this.createHeading(heading));
        }
        block.append(...children);
        return block;
    }

    /** A row: text on the left (title, muted lines), the action on the right (below the text on narrow screens). */
    protected createRow(copy: HTMLElement, leading?: HTMLElement, action?: HTMLElement): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-billing-row';
        if (leading) {
            row.append(leading);
        }
        copy.classList.add('qaap-billing-row-copy');
        row.append(copy);
        if (action) {
            action.classList.add('qaap-billing-row-action');
            row.append(action);
        }
        return row;
    }

    protected createLine(text: string, muted = true): HTMLElement {
        const line = document.createElement('p');
        line.className = muted ? 'qaap-billing-line theia-mod-muted' : 'qaap-billing-line';
        line.textContent = text;
        return line;
    }

    protected createTitle(text: string): HTMLElement {
        const title = document.createElement('h4');
        title.className = 'qaap-billing-title';
        title.textContent = text;
        return title;
    }

    protected createPlanBlock(data: QaapBillingApiResponse, details: QaapBillingDetailsResponse): HTMLElement {
        const status = data.account.subscriptionStatus;
        const live = !!data.account.subscriptionId && status !== undefined && LIVE_SUBSCRIPTION_STATUSES.includes(status);
        const planId = data.entitlements.planId;
        const plan = data.catalog.plans.find(entry => entry.id === planId);

        const icon = document.createElement('span');
        icon.className = 'codicon codicon-credit-card qaap-billing-plan-icon';
        icon.setAttribute('aria-hidden', 'true');

        const copy = document.createElement('div');
        copy.append(this.createTitle(nls.localize('qaap/billingSection/planName', '{0} plan', planLabel(planId))));
        if (live && plan) {
            copy.append(this.createLine(nls.localize(
                'qaap/billingSection/monthlyPrice',
                'Monthly · {0}',
                formatMobileWorkHubBillingAmount(plan.priceUsdMonthly, 'USD'),
            ), false));

        }
        const note = this.planNote(status, live, details);
        if (note) {
            copy.append(this.createLine(note));
        }
        if (details.storageUsedBytes !== undefined && data.entitlements.storageGb > 0) {
            copy.append(this.createStorageUsage(details.storageUsedBytes, data.entitlements.storageGb));
        }

        const canChange = !!data.checkout?.checkoutEnabled || !!data.checkout?.devActivateEnabled;
        let change: HTMLButtonElement | undefined;
        let picker: HTMLElement | undefined;
        if (canChange) {
            const pickerHost = document.createElement('div');
            pickerHost.className = 'qaap-billing-plan-picker';
            picker = pickerHost;
            if (live) {
                pickerHost.hidden = true;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'qaap-billing-button';
                button.textContent = nls.localize('qaap/billingSection/changePlan', 'Change plan');
                button.setAttribute('aria-expanded', 'false');
                button.addEventListener('click', () => {
                    const open = pickerHost.hidden;
                    if (open && !pickerHost.hasChildNodes()) {
                        this.options.renderPlanPicker(pickerHost, data);
                    }
                    pickerHost.hidden = !open;
                    button.setAttribute('aria-expanded', String(open));
                });
                change = button;
            } else {
                // No paid plan: the plans are the whole page, so they are shown without an extra click.
                this.options.renderPlanPicker(pickerHost, data);
            }
        } else {
            copy.append(this.createLine(nls.localize(
                'qaap/billingSection/checkoutUnavailable',
                "Plan changes aren't available on this server.",
            )));
        }
        const block = this.createBlock(undefined, this.createRow(copy, icon, change), ...(picker ? [picker] : []));
        block.classList.add('qaap-billing-plan');
        return block;
    }

    /** "3.2 of 10 GB used" with a bar: the plan is sized by space, so this is how full it is. */
    protected createStorageUsage(usedBytes: number, limitGb: number): HTMLElement {
        const usedGb = usedBytes / BYTES_PER_GB;
        const percent = Math.min(100, Math.round(usedGb / limitGb * 100));
        const formatGb = (value: number): string => new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(value);
        const label = nls.localize('qaap/billingSection/storageUsed', '{0} of {1} GB used by your projects', formatGb(usedGb), formatGb(limitGb));
        const usage = document.createElement('div');
        usage.className = 'qaap-billing-storage';
        usage.classList.toggle('theia-mod-full', usedGb >= limitGb * STORAGE_ALMOST_FULL);
        const meter = document.createElement('div');
        meter.className = 'qaap-billing-storage-bar';
        meter.setAttribute('role', 'meter');
        meter.setAttribute('aria-label', label);
        meter.setAttribute('aria-valuemin', '0');
        meter.setAttribute('aria-valuemax', '100');
        meter.setAttribute('aria-valuenow', String(percent));
        const fill = document.createElement('span');
        fill.style.width = `${percent}%`;
        meter.append(fill);
        usage.append(this.createLine(label), meter);
        return usage;
    }

    protected planNote(status: string | undefined, live: boolean, details: QaapBillingDetailsResponse): string | undefined {
        if (live) {
            const end = details.endsAt ? formatDate(details.endsAt) : undefined;
            if (end) {
                return nls.localize('qaap/billingSection/ends', 'Canceled. You keep this plan until {0}.', end);
            }
            const date = details.renewsAt ? formatDate(details.renewsAt) : undefined;
            const renewal = date
                ? nls.localize('qaap/billingSection/renews', 'Your subscription renews on {0}.', date)
                : undefined;
            if (status === 'past_due') {
                const failed = nls.localize('qaap/billingSection/pastDue', 'Your last payment did not go through.');
                return renewal ? `${failed} ${renewal}` : failed;
            }
            return renewal;
        }
        if (status === 'canceled') {
            return nls.localize('qaap/billingSection/canceled', 'Your subscription was canceled.');
        }
        return nls.localize('qaap/billingSection/noSubscription', 'No paid subscription.');
    }

    /** The card on file. Whop keeps it, so changing it opens Whop's page; without a card only that link is left. */
    protected createPaymentBlock(card: QaapBillingCardSummary | undefined, manageUrl: string | undefined): HTMLElement | undefined {
        const update = isMobileWorkHubBillingPageUrl(manageUrl) ? this.createWhopLink(manageUrl) : undefined;
        if (!card && !update) {
            return undefined;
        }
        const heading = nls.localize('qaap/billingSection/payment', 'Payment');
        const description = nls.localize('qaap/billingSection/paymentDescription', 'Whop keeps your card and charges it. Qaaq never sees the full number.');
        const block = document.createElement('div');
        block.className = 'qaap-billing-block qaap-billing-payment';
        block.append(this.createHeading(heading), this.createLine(description));
        const copy = document.createElement('div');
        let badge: HTMLElement | undefined;
        if (card) {
            badge = document.createElement('span');
            badge.className = 'qaap-billing-brand';
            badge.dataset.brand = card.brand?.toLowerCase() ?? '';
            badge.textContent = brandLabel(card.brand);
            badge.setAttribute('aria-hidden', 'true');
            copy.append(this.createTitle(`${brandLabel(card.brand)} •••• ${card.last4}`));
            if (card.expiryMonth !== undefined && card.expiryYear !== undefined) {
                copy.append(this.createLine(nls.localize(
                    'qaap/billingSection/expires',
                    'Expires {0}/{1}',
                    String(card.expiryMonth).padStart(2, '0'),
                    String(card.expiryYear),
                )));
            }
        } else {
            copy.append(this.createTitle(nls.localize('qaap/billingSection/cardOnWhop', 'Card')));
        }
        block.append(this.createRow(copy, badge, update));
        return block;
    }

    protected createWhopLink(url: string): HTMLAnchorElement {
        const link = document.createElement('a');
        link.className = 'qaap-billing-button';
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = nls.localize('qaap/billingSection/updateCard', 'Update');
        link.title = nls.localize('qaap/billingSection/updateCardTitle', 'Change your card on Whop');
        link.setAttribute('aria-label', link.title);
        link.addEventListener('click', event => {
            if (this.options.openUrl) {
                event.preventDefault();
                this.options.openUrl(url);
            }
        });
        return link;
    }

    protected createInvoicesBlock(invoices: readonly QaapBillingInvoiceSummary[] | undefined): HTMLElement | undefined {
        if (!invoices || invoices.length === 0) {
            return undefined;
        }
        const scroll = document.createElement('div');
        scroll.className = 'qaap-billing-invoices-scroll';
        const table = document.createElement('table');
        table.className = 'qaap-billing-table';
        const headings = [
            nls.localize('qaap/billingSection/colDate', 'Date'),
            nls.localize('qaap/billingSection/colTotal', 'Total'),
            nls.localize('qaap/billingSection/colStatus', 'Status'),
            nls.localize('qaap/billingSection/colActions', 'Actions'),
        ];
        const head = table.createTHead().insertRow();
        for (const heading of headings) {
            const cell = document.createElement('th');
            cell.scope = 'col';
            cell.textContent = heading;
            if (heading === headings[1]) {
                cell.classList.add('qaap-billing-amount');
            }
            head.append(cell);
        }
        const body = table.createTBody();
        for (const invoice of invoices) {
            this.appendInvoiceRow(body, invoice, headings);
        }
        scroll.append(table);
        const block = this.createBlock(nls.localize('qaap/billingSection/invoices', 'Invoices'), scroll);
        block.classList.add('qaap-billing-invoices');
        return block;
    }

    protected appendInvoiceRow(body: HTMLTableSectionElement, invoice: QaapBillingInvoiceSummary, headings: readonly string[]): void {
        const row = body.insertRow();
        const date = formatDate(invoice.date) ?? invoice.date;
        const cells: Array<string | HTMLElement | undefined> = [
            date,
            this.createInvoiceTotal(invoice),
            statusLabel(invoice.status),
            this.createInvoicePdfLink(invoice, date),
        ];
        cells.forEach((content, index) => {
            const cell = row.insertCell();
            cell.dataset.label = headings[index];
            if (index === 1) {
                cell.classList.add('qaap-billing-amount');
            }
            if (typeof content === 'string') {
                cell.textContent = content;
            } else if (content) {
                cell.append(content);
            }
        });
    }

    /** The amount charged; when it includes tax, an (i) says how much. */
    protected createInvoiceTotal(invoice: QaapBillingInvoiceSummary): HTMLElement {
        const total = document.createElement('span');
        total.className = 'qaap-billing-total';
        if (invoice.taxAmount) {
            const text = nls.localize('qaap/billingSection/taxIncluded', 'Includes {0} of tax', formatMobileWorkHubBillingAmount(invoice.taxAmount, invoice.currency));
            const info = document.createElement('span');
            info.className = 'codicon codicon-info';
            info.title = text;
            info.setAttribute('role', 'img');
            info.setAttribute('aria-label', text);
            total.append(info);
        }
        total.append(document.createTextNode(formatMobileWorkHubBillingAmount(invoice.totalAmount, invoice.currency)));
        return total;
    }

    /** Only a path of this server's own billing API is ever linked. */
    protected createInvoicePdfLink(invoice: QaapBillingInvoiceSummary, date: string): HTMLElement | undefined {
        if (!invoice.pdfPath?.startsWith(`${QAAP_BILLING_INVOICE_PDF_API_PATH}?`)) {
            return undefined;
        }
        const link = document.createElement('a');
        link.className = 'qaap-billing-link';
        link.href = invoice.pdfPath;
        link.download = '';
        link.textContent = nls.localize('qaap/billingSection/downloadPdf', 'Download PDF');
        link.setAttribute('aria-label', nls.localize('qaap/billingSection/downloadPdfOf', 'Download the invoice of {0} as a PDF', date));
        return link;
    }

    protected createCancelBlock(data: QaapBillingApiResponse): HTMLElement | undefined {
        const status = data.account.subscriptionStatus;
        if (!data.account.subscriptionId || status === undefined || !LIVE_SUBSCRIPTION_STATUSES.includes(status)) {
            return undefined;
        }
        const copy = document.createElement('div');
        copy.append(
            this.createTitle(nls.localize('qaap/billingSection/cancelPlanLabel', 'Cancel plan')),
            this.createLine(nls.localize('qaap/billingSection/cancelDescription', 'You keep the plan until the end of the period you paid for.')),
        );
        const error = document.createElement('p');
        error.className = 'qaap-billing-error';
        error.setAttribute('role', 'alert');
        error.hidden = true;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-billing-button theia-mod-danger';
        button.textContent = nls.localize('qaap/billingSection/cancel', 'Cancel');
        button.setAttribute('aria-label', nls.localize('qaap/billingSection/cancelPlan', 'Cancel plan'));
        button.addEventListener('click', () => void this.handleCancel(button, error, planLabel(data.entitlements.planId)));
        const block = this.createBlock(nls.localize('qaap/billingSection/cancellation', 'Cancellation'), this.createRow(copy, undefined, button), error);
        block.classList.add('qaap-billing-cancel');
        return block;
    }

    protected async handleCancel(button: HTMLButtonElement, error: HTMLElement, planName: string): Promise<void> {
        if (this.cancelBusy) {
            return;
        }
        error.hidden = true;
        this.cancelBusy = true;
        button.disabled = true;
        try {
            if (!await this.options.confirmCancel(planName)) {
                return;
            }
            await this.options.cancel();
            this.cancelBusy = false;
            await this.show();
        } catch (cause) {
            error.textContent = this.options.errorMessage?.(cause)
                ?? nls.localize('qaap/billingSection/cancelFailed', "Couldn't cancel the plan. Try again.");
            error.hidden = false;
        } finally {
            this.cancelBusy = false;
            button.disabled = false;
        }
    }
}
