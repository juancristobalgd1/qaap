// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapBillingApiResponse, QaapBillingDetailsResponse } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { rememberQaapAccountBillingPlanId } from './qaap-workbench-account-menu';
import {
    MobileWorkHubBillingSection,
    formatMobileWorkHubBillingAmount,
    isMobileWorkHubBillingPageUrl,
} from './mobile-work-hub-billing-section';

disableImportJSDOM();

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

const PLANS = [
    { id: 'starter', priceUsdMonthly: 4.99, memoryOptionsGb: [2], defaultMemoryGb: 2, cpuLimit: 2, storageGb: 10, maxActiveRepos: 3, maxConcurrentAgents: 2, idlePauseMinutes: 30 },
    { id: 'pro', priceUsdMonthly: 12, memoryOptionsGb: [2, 4], defaultMemoryGb: 2, cpuLimit: 4, storageGb: 30, maxActiveRepos: 10, maxConcurrentAgents: 4, idlePauseMinutes: 360 },
];

function billing(overrides: { planId?: string; status?: string; subscriptionId?: string; checkoutEnabled?: boolean; devActivateEnabled?: boolean } = {}): QaapBillingApiResponse {
    const planId = overrides.planId ?? 'pro';
    return {
        account: { login: 'octocat', planId, updatedAt: '2026-12-01T00:00:00Z', subscriptionId: overrides.subscriptionId, subscriptionStatus: overrides.status },
        entitlements: { planId, ...PLANS.find(plan => plan.id === planId)! },
        catalog: { plans: PLANS },
        checkout: { checkoutEnabled: overrides.checkoutEnabled ?? true, devActivateEnabled: overrides.devActivateEnabled ?? false, payablePlanIds: ['starter', 'pro'] },
    };
}

describe('MobileWorkHubBillingSection', () => {

    useSuiteJSDOM();

    interface Harness {
        section: MobileWorkHubBillingSection;
        cancels: number;
        pickers: number;
        confirmed: string[];
        opened: string[];
    }

    function create(
        data: QaapBillingApiResponse | undefined,
        details: QaapBillingDetailsResponse | undefined,
        confirm = true,
    ): Harness {
        const harness: Harness = { section: undefined as never, cancels: 0, pickers: 0, confirmed: [], opened: [] };
        harness.section = new MobileWorkHubBillingSection({
            loadBilling: async () => data,
            loadDetails: async () => details,
            cancel: async () => { harness.cancels++; },
            confirmCancel: async planName => { harness.confirmed.push(planName); return confirm; },
            renderPlanPicker: host => { harness.pickers++; host.textContent = 'picker'; },
            openUrl: url => harness.opened.push(url),
        });
        document.body.append(harness.section.node);
        return harness;
    }

    const text = (harness: Harness): string => harness.section.node.textContent ?? '';

    afterEach(() => {
        document.body.replaceChildren();
        // show() remembers the plan for the account menu label; do not leak it into other suites.
        rememberQaapAccountBillingPlanId(undefined);
    });

    it('shows the plan, its monthly price and the renewal date from the backend', async () => {
        const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), { renewsAt: '2026-12-25T10:00:00.000Z' });
        await h.section.show();
        expect(text(h)).to.contain('Pro plan');
        expect(text(h)).to.contain('Monthly · $12');
        expect(text(h)).to.contain('Your subscription renews on');
        expect(text(h)).to.contain('2026');
        expect(h.section.node.querySelector('button')?.textContent).to.equal('Change plan');
    });

    it('hides payment, invoices and the cancel block when the backend reports none of them', async () => {
        const h = create(billing({ planId: 'starter' }), {});
        await h.section.show();
        expect(h.section.node.querySelector('.qaap-billing-payment')).to.equal(null);
        expect(h.section.node.querySelector('.qaap-billing-invoices')).to.equal(null);
        expect(h.section.node.querySelector('.qaap-billing-cancel')).to.equal(null);
        expect(text(h)).to.contain('No paid subscription.');
        // No paid plan: the plans are shown at once (the picker, not a "Choose a plan" button).
        expect(h.section.node.querySelector('.qaap-billing-plan button')).to.equal(null);
        expect(text(h)).to.contain('picker');
        expect(text(h)).to.not.contain('Monthly');
    });

    it('treats failed details as absent and still shows the plan', async () => {
        const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), undefined);
        await h.section.show();
        expect(text(h)).to.contain('Pro plan');
        expect(text(h)).to.not.contain('renews on');
        expect(h.section.node.querySelector('.qaap-billing-payment')).to.equal(null);
    });

    it('shows how full the plan storage is, and warns when it is almost full', async () => {
        const h = create(billing({ planId: 'starter' }), { storageUsedBytes: 3.2 * 1024 ** 3 });
        await h.section.show();
        expect(text(h)).to.contain('3.2 of 10 GB used by your projects');
        const meter = h.section.node.querySelector('[role="meter"]')!;
        expect(meter.getAttribute('aria-valuenow')).to.equal('32');
        expect(h.section.node.querySelector('.qaap-billing-storage.theia-mod-full')).to.equal(null);

        const full = create(billing({ planId: 'starter' }), { storageUsedBytes: 12 * 1024 ** 3 });
        await full.section.show();
        expect(full.section.node.querySelector('.qaap-billing-storage.theia-mod-full [role="meter"]')?.getAttribute('aria-valuenow')).to.equal('100');
    });

    it('says billing is unavailable when the server cannot answer, without broken blocks', async () => {
        const h = create(undefined, undefined);
        await h.section.show();
        expect(text(h)).to.equal("Billing isn't available on this server.");
        expect(h.section.node.querySelector('button')).to.equal(null);
    });

    it('offers no plan change when checkout is not available', async () => {
        const h = create(billing({ planId: 'starter', checkoutEnabled: false }), {});
        await h.section.show();
        expect(h.section.node.querySelector('.qaap-billing-plan button')).to.equal(null);
        expect(text(h)).to.contain("Plan changes aren't available on this server.");
    });

    it('shows the plans at once, without a click, when the account has no paid plan', async () => {
        const h = create(billing({ planId: 'starter', checkoutEnabled: true }), {});
        await h.section.show();
        const picker = h.section.node.querySelector<HTMLElement>('.qaap-billing-plan-picker')!;
        expect(picker.hidden).to.equal(false);
        expect(h.pickers).to.equal(1);
        expect(h.section.node.querySelector('.qaap-billing-plan button')).to.equal(null);
    });

    it('opens the plan picker once and toggles it', async () => {
        const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), {});
        await h.section.show();
        const change = h.section.node.querySelector<HTMLButtonElement>('.qaap-billing-plan button')!;
        const picker = h.section.node.querySelector<HTMLElement>('.qaap-billing-plan-picker')!;
        expect(picker.hidden).to.equal(true);
        change.click();
        expect(picker.hidden).to.equal(false);
        expect(change.getAttribute('aria-expanded')).to.equal('true');
        change.click();
        change.click();
        expect(h.pickers).to.equal(1);
    });

    it('renders the card on file with brand, last four and expiry', async () => {
        const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), { paymentMethod: { brand: 'visa', last4: '5822', expiryMonth: 2, expiryYear: 2031 } });
        await h.section.show();
        const block = h.section.node.querySelector('.qaap-billing-payment')!;
        expect(block.textContent).to.contain('Visa •••• 5822');
        expect(block.textContent).to.contain('Expires 02/2031');
        expect(block.querySelector('button')).to.equal(null);
        expect(block.querySelector('.qaap-billing-brand')?.textContent).to.equal('Visa');
    });

    describe('payments', () => {
        const invoices = [
            { id: 'i1', date: '2026-11-25T00:00:00.000Z', totalAmount: 12, currency: 'USD', status: 'paid' },
            { id: 'i2', date: '2026-10-25T00:00:00.000Z', totalAmount: 21.78, currency: 'EUR', status: 'paid' },
            { id: 'i3', date: '2026-09-25T00:00:00.000Z', totalAmount: 5, currency: 'USD', status: 'void' },
        ];

        it('is a real table with header cells, each payment in its own currency', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), { invoices });
            await h.section.show();
            const table = h.section.node.querySelector('table')!;
            expect(Array.from(table.querySelectorAll('th')).map(th => th.textContent)).to.deep.equal(['Date', 'Total', 'Status', 'Actions']);
            const rows = table.querySelectorAll('tbody tr');
            expect(rows).to.have.length(3);
            expect(rows[0].textContent).to.contain('$12.00');
            expect(rows[0].textContent).to.contain('Paid');
            expect(rows[1].textContent).to.contain('€');
            expect(rows[2].textContent).to.contain('Void');
        });

        it('links to Whop to change the card, and only there', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'mem_1' }), { manageUrl: 'https://whop.com/billing/manage/x' });
            await h.section.show();
            const link = h.section.node.querySelector<HTMLAnchorElement>('.qaap-billing-payment a')!;
            expect([link.href, link.target, link.rel]).to.deep.equal(['https://whop.com/billing/manage/x', '_blank', 'noopener noreferrer']);
            link.click();
            expect(h.opened).to.deep.equal(['https://whop.com/billing/manage/x']);
            const hostile = create(billing({ status: 'active', subscriptionId: 'mem_1' }), { manageUrl: 'https://whop.com.evil.example/x' });
            await hostile.section.show();
            expect(hostile.section.node.querySelector('.qaap-billing-payment')).to.equal(null);
        });

        it('says how much tax an invoice includes and downloads it from this server only', async () => {
            const pdfPath = '/qaap/api/billing/invoice-pdf?id=i1';
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), {
                invoices: [
                    { ...invoices[1], taxAmount: 3.78, pdfPath },
                    { ...invoices[0], pdfPath: 'https://evil.example/qaap/api/billing/invoice-pdf?id=i1' },
                    { ...invoices[2] },
                ],
            });
            await h.section.show();
            const rows = h.section.node.querySelectorAll('tbody tr');
            const info = rows[0].querySelector('.codicon-info')!;
            expect(info.getAttribute('aria-label')).to.contain('3.78').and.contain('tax');
            const link = rows[0].querySelector('a')!;
            expect([link.getAttribute('href'), link.hasAttribute('download'), link.textContent]).to.deep.equal([pdfPath, true, 'Download PDF']);
            expect(Array.from(rows).slice(1).map(row => row.querySelector('a, .codicon-info'))).to.deep.equal([null, null]);
        });

        it('is hidden for an empty list', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), { invoices: [] });
            await h.section.show();
            expect(h.section.node.querySelector('.qaap-billing-invoices')).to.equal(null);
        });

        it('labels unpaid and overdue invoices', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), {
                invoices: [
                    { id: 'u', date: '2026-12-25T00:00:00.000Z', totalAmount: 12, currency: 'USD', status: 'unpaid' },
                    { id: 'o', date: '2026-11-25T00:00:00.000Z', totalAmount: 12, currency: 'USD', status: 'overdue' },
                ],
            });
            await h.section.show();
            const rows = h.section.node.querySelectorAll('tbody tr');
            expect(rows[0].textContent).to.contain('Unpaid');
            expect(rows[1].textContent).to.contain('Overdue');
        });

        it('only accepts https Whop urls', () => {
            expect(['https://whop.com/a', 'https://sandbox.whop.com/a', 'http://whop.com/a', 'https://whop.com.evil.example/a', 'javascript:alert(1)', undefined]
                .map(url => isMobileWorkHubBillingPageUrl(url))).to.deep.equal([true, true, false, false, false, false]);
        });

        it('formats an unknown currency code without throwing', () => {
            expect(formatMobileWorkHubBillingAmount(3, 'ZZZZ')).to.contain('ZZZZ');
        });
    });

    describe('cancel plan', () => {
        it('asks for confirmation, then cancels and reloads', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), {});
            await h.section.show();
            h.section.node.querySelector<HTMLButtonElement>('.qaap-billing-cancel button')!.click();
            await flush();
            expect(h.confirmed).to.deep.equal(['Pro']);
            expect(h.section.node.textContent).to.contain('You keep the plan until the end of the period you paid for.');
            expect(h.cancels).to.equal(1);
        });

        it('does nothing when the confirmation is declined', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), {}, false);
            await h.section.show();
            const button = h.section.node.querySelector<HTMLButtonElement>('.qaap-billing-cancel button')!;
            button.click();
            await flush();
            expect(h.cancels).to.equal(0);
            expect(button.disabled).to.equal(false);
        });

        it('shows the failure and keeps the button usable', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'sub_1' }), {});
            (h.section as unknown as { options: { cancel(): Promise<void> } }).options.cancel = async () => { throw new Error('nope'); };
            await h.section.show();
            const button = h.section.node.querySelector<HTMLButtonElement>('.qaap-billing-cancel button')!;
            button.click();
            await flush();
            const error = h.section.node.querySelector<HTMLElement>('.qaap-billing-error')!;
            expect(error.hidden).to.equal(false);
            expect(error.textContent).to.contain("Couldn't cancel");
            expect(button.disabled).to.equal(false);
        });

        it('says until when a canceled plan lasts, with nothing left to cancel', async () => {
            const h = create(billing({ status: 'active', subscriptionId: 'mem_1' }), { endsAt: '2027-01-20T10:00:00.000Z' });
            await h.section.show();
            expect(text(h)).to.match(/Canceled\. You keep this plan until .*2027/);
            expect(h.section.node.querySelector('.qaap-billing-cancel')).to.equal(null);
        });

        it('is not offered for a canceled or absent subscription', async () => {
            const canceled = create(billing({ planId: 'starter', status: 'canceled', subscriptionId: 'sub_1' }), {});
            await canceled.section.show();
            expect(canceled.section.node.querySelector('.qaap-billing-cancel')).to.equal(null);
            expect(text(canceled)).to.contain('Your subscription was canceled.');
        });
    });
});
