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

const BYTES_PER_GB = 1024 ** 3;
/** From this share of the plan's space on, the bar changes color. */
const STORAGE_ALMOST_FULL = 0.9;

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

    /** A settings card with its heading above it (the plan card has none). */
    protected createCard(heading: string | undefined, ...children: HTMLElement[]): HTMLElement {
        const block = document.createElement('div');
        block.className = 'qaap-billing-block';
        const card = document.createElement('div');
        card.className = 'theia-mobile-work-hub-settings-card qaap-billing-card';
        card.append(...children);
        if (heading) {
            block.append(this.createHeading(heading));
        }
        block.append(card);
        return block;
    }

    /** A card row: text on the left (title, muted lines), the action on the right (below the text on narrow screens). */
    protected createRow(copy: HTMLElement, leading?: HTMLElement, action?: HTMLElement): HTMLElement {
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-settings-row qaap-billing-row';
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
        const note = this.planNote(status, live, details.renewsAt);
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
            pickerHost.hidden = true;
            picker = pickerHost;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'qaap-billing-button';
            button.textContent = live
                ? nls.localize('qaap/billingSection/changePlan', 'Change plan')
                : nls.localize('qaap/billingSection/choosePlan', 'Choose a plan');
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
            copy.append(this.createLine(nls.localize(
                'qaap/billingSection/checkoutUnavailable',
                "Plan changes aren't available on this server.",
            )));
        }
        const block = this.createCard(undefined, this.createRow(copy, icon, change), ...(picker ? [picker] : []));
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
        const badge = document.createElement('span');
        badge.className = 'qaap-billing-brand';
        badge.textContent = brandLabel(card.brand);
        const copy = document.createElement('div');
        copy.append(this.createTitle(`${brandLabel(card.brand)} •••• ${card.last4}`));
        if (card.expiryMonth !== undefined && card.expiryYear !== undefined) {
            copy.append(this.createLine(nls.localize(
                'qaap/billingSection/expires',
                'Expires {0}/{1}',
                String(card.expiryMonth).padStart(2, '0'),
                String(card.expiryYear),
            )));
        }
        const block = this.createCard(nls.localize('qaap/billingSection/payment', 'Payment'), this.createRow(copy, badge));
        block.classList.add('qaap-billing-payment');
        return block;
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
        const block = this.createCard(nls.localize('qaap/billingSection/invoices', 'Invoices'), scroll);
        block.classList.add('qaap-billing-invoices');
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
        const copy = document.createElement('div');
        copy.append(
            this.createTitle(nls.localize('qaap/billingSection/cancelPlanLabel', 'Cancel plan')),
            // The backend moves the account to Starter as soon as the cancellation is applied (qaap-billing-store).
            this.createLine(nls.localize('qaap/billingSection/cancelDescription', "You'll move to the Starter plan.")),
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
        const block = this.createCard(nls.localize('qaap/billingSection/cancellation', 'Cancellation'), this.createRow(copy, undefined, button), error);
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
