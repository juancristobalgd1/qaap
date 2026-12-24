// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as vm from 'vm';
import { QaapCloudPlanPage } from './qaap-cloud-plan-page';

describe('QaapCloudPlanPage', () => {

    const page = new QaapCloudPlanPage();
    const scriptOf = (html: string): string => /<script nonce="n">([\s\S]*?)<\/script>/.exec(html)![1];

    /** Runs the page's own script against a small stand-in of the browser. */
    const run = (search: string, answer: (path: string, body: any) => { ok: boolean; body?: object }): {
        click(plan: string): Promise<void>; status(): string; went: string[]; posts: Array<[string, any]>; settle(): Promise<void>;
    } => {
        const went: string[] = [];
        const posts: Array<[string, any]> = [];
        const element = (plan?: string): any => {
            const listeners: Record<string, () => unknown> = {};
            return { dataset: { plan }, disabled: false, textContent: '', classList: { toggle: () => undefined }, listeners, addEventListener: (type: string, listener: () => unknown) => { listeners[type] = listener; } };
        };
        const buttons = [element('starter'), element('pro')];
        const byId: Record<string, any> = { status: element(), signout: element() };
        const settle = async (): Promise<void> => { for (let round = 0; round < 60; round++) { await new Promise(resolve => setImmediate(resolve)); } };
        vm.runInNewContext(scriptOf(page.render({ login: 'alice', ended: false }, 'n')), {
            document: { getElementById: (id: string) => byId[id], querySelectorAll: () => buttons },
            location: { search, assign: (url: string) => went.push(url), replace: (url: string) => went.push(`replace ${url}`) },
            fetch: async (path: string, init: { body: string }) => {
                const body = JSON.parse(init.body);
                posts.push([path, body]);
                const result = answer(path, body);
                return { ok: result.ok, json: async () => result.body ?? {} };
            },
            setTimeout: (listener: () => void) => setImmediate(listener), addEventListener: () => undefined, URLSearchParams,
        });
        return {
            went, posts, settle, status: () => byId.status.textContent,
            click: async plan => { await buttons.find(button => button.dataset.plan === plan).listeners.click(); await settle(); },
        };
    };

    it('escapes the login and offers only what is sold, plus the free desktop app', () => {
        const html = page.render({ login: '<img src=x>', ended: false }, 'n');
        expect(html).to.contain('Signed in as &#60;img src=x&#62;').and.not.contain('<img');
        expect(html).to.contain('Choose a plan to use Qaaq in the cloud').and.contain('$4.99').and.contain('$12').and.contain('Desktop app: free');
        expect(page.contentSecurityPolicy('n')).to.contain("default-src 'none'").and.contain("script-src 'nonce-n'").and.contain("frame-ancestors 'none'");
    });

    it('sends an overdue account to fix its payment instead of buying the same plan again', () => {
        const html = page.render({ login: 'alice', ended: true, overdue: { planId: 'starter', manageUrl: 'https://whop.com/billing/manage/x?a=1&b=2' } }, 'n');
        expect(html).to.contain('Your payment did not go through').and.contain('href="https://whop.com/billing/manage/x?a=1&#38;b=2"').and.contain('data-plan="pro"').and.not.contain('data-plan="starter"');
        expect(page.render({ login: 'alice', ended: true, overdue: { planId: 'starter' } }, 'n')).to.contain('email Whop sent you');
    });

    it('goes to the checkout of the chosen plan, and says so when it cannot', async () => {
        const good = run('', () => ({ ok: true, body: { url: 'https://whop.com/checkout/x' } }));
        await good.click('pro');
        expect([good.posts, good.went]).to.deep.equal([[['/qaap/api/billing/checkout', { planId: 'pro' }]], ['https://whop.com/checkout/x']]);
        const bad = run('', () => ({ ok: false, body: { error: 'checkout_not_configured' } }));
        await bad.click('starter');
        expect(bad.went).to.deep.equal([]);
        expect(bad.status()).to.contain('could not be opened');
    });

    it('opens the app once the payment is confirmed after the return', async () => {
        let attempts = 0;
        const back = run('?qaapBilling=success&plan=pro&checkout=abc', () => ({ ok: ++attempts === 3 }));
        await back.settle();
        expect(back.posts[0]).to.deep.equal(['/qaap/api/billing/confirm-checkout', { checkoutId: 'abc' }]);
        expect([attempts, back.went]).to.deep.equal([3, ['replace /']]);
    });
});
