// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapBillingApiResponse,
    QaapBillingCardSummary,
    QaapBillingDetailsResponse,
    QaapBillingInvoiceSummary,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';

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

/** Subscription states that still bill the account (the ones the backend keeps a plan for). */
const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = ['active', 'past_due'];

/** Only https links on an Airwallex domain are ever opened from an invoice row. */
export function isMobileWorkHubBillingDocumentUrl(value: string | undefined): value is string {
    if (!value) {
        return false;
    }
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase();
        return url.protocol === 'https:' && (host === 'airwallex.com' || host.endsWith('.airwallex.com'));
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

function planLabel(planId: string): string {
    return planId === 'pro'
        ? nls.localize('qaap/billingSection/planPro', 'Pro')
        : nls.localize('qaap/billingSection/planStarter', 'Starter');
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
 * live, its renewal date; the card on file and the invoices when Airwallex can supply them (each block is left out
 * otherwise); "Change plan" (the plan picker) where checkout is available; and "Cancel plan" for a live subscription,
 * behind a confirmation. Without a billing backend it says so instead of showing empty blocks.
 *
 * Every text that comes from the backend is inserted with `textContent`; links are only set for https Airwallex URLs.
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
        this.render(data, details ?? {});
    }

    dispose(): void {
        this.disposed = true;
        this.loadToken++;
        this.node.replaceChildren();
    }

    protected render(data: QaapBillingApiResponse, details: QaapBillingDetailsResponse): void {
        const blocks: HTMLElement[] = [this.createPlanBlock(data, details)];
        const card = this.createPaymentBlock(details.paymentMethod);
        if (card) {
            blocks.push(card);
        }
        const invoices = this.createInvoicesBlock(details.invoices);
        if (invoices) {
            blocks.push(invoices);
        }
        const cancel = this.createCancelBlock(data);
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

    protected createPlanBlock(data: QaapBillingApiResponse, details: QaapBillingDetailsResponse): HTMLElement {
        const block = document.createElement('div');
        block.className = 'qaap-billing-block qaap-billing-plan';
        const status = data.account.subscriptionStatus;
        const live = !!data.account.subscriptionId && status !== undefined && LIVE_SUBSCRIPTION_STATUSES.includes(status);
        const planId = data.entitlements.planId;
        const plan = data.catalog.plans.find(entry => entry.id === planId);

        const icon = document.createElement('span');
        icon.className = 'codicon codicon-credit-card qaap-billing-plan-icon';
        icon.setAttribute('aria-hidden', 'true');

        const copy = document.createElement('div');
        copy.className = 'qaap-billing-plan-copy';
        const name = document.createElement('h3');
        name.className = 'qaap-billing-plan-name';
        name.textContent = nls.localize('qaap/billingSection/planName', '{0} plan', planLabel(planId));
        copy.append(name);
        if (live && plan) {
            const price = document.createElement('p');
            price.className = 'qaap-billing-plan-line';
            price.textContent = nls.localize(
                'qaap/billingSection/monthlyPrice',
                'Monthly · {0}',
                formatMobileWorkHubBillingAmount(plan.priceUsdMonthly, 'USD'),
            );
            copy.append(price);
        }
        const note = this.planNote(status, live, details.renewsAt);
        if (note) {
            const line = document.createElement('p');
            line.className = 'qaap-billing-plan-line theia-mod-muted';
            line.textContent = note;
            copy.append(line);
        }
        block.append(icon, copy);

        const canChange = !!data.checkout?.checkoutEnabled || !!data.checkout?.devActivateEnabled;
        if (canChange) {
            const picker = document.createElement('div');
            picker.className = 'qaap-billing-plan-picker';
            picker.hidden = true;
            const change = document.createElement('button');
            change.type = 'button';
            change.className = 'qaap-billing-button';
            change.textContent = live
                ? nls.localize('qaap/billingSection/changePlan', 'Change plan')
                : nls.localize('qaap/billingSection/choosePlan', 'Choose a plan');
            change.setAttribute('aria-expanded', 'false');
            change.addEventListener('click', () => {
                const open = picker.hidden;
                if (open && !picker.hasChildNodes()) {
                    this.options.renderPlanPicker(picker, data);
                }
                picker.hidden = !open;
                change.setAttribute('aria-expanded', String(open));
            });
            block.append(change, picker);
        } else {
            const unavailable = document.createElement('p');
            unavailable.className = 'qaap-billing-plan-line theia-mod-muted qaap-billing-plan-unavailable';
            unavailable.textContent = nls.localize(
                'qaap/billingSection/checkoutUnavailable',
                "Plan changes aren't available on this server.",
            );
            copy.append(unavailable);
        }
        return block;
    }

    protected planNote(status: string | undefined, live: boolean, renewsAt: string | undefined): string | undefined {
        if (live) {
            const date = renewsAt ? formatDate(renewsAt) : undefined;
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

    protected createPaymentBlock(card: QaapBillingCardSummary | undefined): HTMLElement | undefined {
        if (!card) {
            return undefined;
        }
        const block = document.createElement('div');
        block.className = 'qaap-billing-block qaap-billing-payment';
        const row = document.createElement('div');
        row.className = 'qaap-billing-card';
        const title = document.createElement('p');
        title.className = 'qaap-billing-card-title';
        title.textContent = `${brandLabel(card.brand)} •••• ${card.last4}`;
        row.append(title);
        if (card.expiryMonth !== undefined && card.expiryYear !== undefined) {
            const expiry = document.createElement('p');
            expiry.className = 'qaap-billing-plan-line theia-mod-muted';
            expiry.textContent = nls.localize(
                'qaap/billingSection/expires',
                'Expires {0}/{1}',
                String(card.expiryMonth).padStart(2, '0'),
                String(card.expiryYear),
            );
            row.append(expiry);
        }
        block.append(this.createHeading(nls.localize('qaap/billingSection/payment', 'Payment')), row);
        return block;
    }

    protected createInvoicesBlock(invoices: readonly QaapBillingInvoiceSummary[] | undefined): HTMLElement | undefined {
        if (!invoices || invoices.length === 0) {
            return undefined;
        }
        const block = document.createElement('div');
        block.className = 'qaap-billing-block qaap-billing-invoices';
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
            head.append(cell);
        }
        const body = table.createTBody();
        for (const invoice of invoices) {
            this.appendInvoiceRow(body, invoice, headings);
        }
        scroll.append(table);
        block.append(this.createHeading(nls.localize('qaap/billingSection/invoices', 'Invoices')), scroll);
        return block;
    }

    protected appendInvoiceRow(body: HTMLTableSectionElement, invoice: QaapBillingInvoiceSummary, headings: readonly string[]): void {
        const row = body.insertRow();
        const date = formatDate(invoice.date) ?? invoice.date;
        const cells: Array<string | HTMLElement | undefined> = [
            date,
            formatMobileWorkHubBillingAmount(invoice.totalAmount, invoice.currency),
            statusLabel(invoice.status),
            this.createInvoiceAction(invoice, date),
        ];
        cells.forEach((content, index) => {
            const cell = row.insertCell();
            cell.dataset.label = headings[index];
            if (typeof content === 'string') {
                cell.textContent = content;
            } else if (content) {
                cell.append(content);
            }
        });
    }

    protected createInvoiceAction(invoice: QaapBillingInvoiceSummary, date: string): HTMLElement | undefined {
        const pdf = isMobileWorkHubBillingDocumentUrl(invoice.pdfUrl) ? invoice.pdfUrl : undefined;
        const url = pdf ?? (isMobileWorkHubBillingDocumentUrl(invoice.hostedUrl) ? invoice.hostedUrl : undefined);
        if (!url) {
            return undefined;
        }
        const link = document.createElement('a');
        link.className = 'qaap-billing-link';
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = pdf
            ? nls.localize('qaap/billingSection/downloadPdf', 'Download PDF')
            : nls.localize('qaap/billingSection/viewInvoice', 'View invoice');
        link.setAttribute('aria-label', pdf
            ? nls.localize('qaap/billingSection/downloadPdfFor', 'Download PDF of the invoice from {0}', date)
            : nls.localize('qaap/billingSection/viewInvoiceFor', 'View the invoice from {0}', date));
        link.addEventListener('click', event => {
            if (this.options.openUrl) {
                event.preventDefault();
                this.options.openUrl(url);
            }
        });
        return link;
    }

    protected createCancelBlock(data: QaapBillingApiResponse): HTMLElement | undefined {
        const status = data.account.subscriptionStatus;
        if (!data.account.subscriptionId || status === undefined || !LIVE_SUBSCRIPTION_STATUSES.includes(status)) {
            return undefined;
        }
        const block = document.createElement('div');
        block.className = 'qaap-billing-block qaap-billing-cancel';
        const label = document.createElement('p');
        label.className = 'qaap-billing-cancel-label';
        label.textContent = nls.localize('qaap/billingSection/cancelPlanLabel', 'Cancel plan');
        const error = document.createElement('p');
        error.className = 'qaap-billing-error';
        error.setAttribute('role', 'alert');
        error.hidden = true;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-billing-button theia-mod-danger';
        button.textContent = nls.localize('qaap/billingSection/cancelPlan', 'Cancel plan');
        button.addEventListener('click', () => void this.handleCancel(button, error, planLabel(data.entitlements.planId)));
        block.append(this.createHeading(nls.localize('qaap/billingSection/cancellation', 'Cancellation')), label, button, error);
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
