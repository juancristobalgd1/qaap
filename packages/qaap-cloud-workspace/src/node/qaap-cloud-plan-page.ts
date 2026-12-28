// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { injectable } from '@theia/core/shared/inversify';
import { QAAP_AUTH_API_PATH } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QAAP_BILLING_CHECKOUT_API_PATH, QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH } from '../common/qaap-cloud-api-types';
import { QAAP_BILLING_PLANS, isQaapPaidPlanId, type QaapBillingPlan } from '../common/qaap-billing-plans';

export interface QaapCloudPlanPageView {
    readonly login: string;
    /** They had a plan and it ended, or its payment kept failing: their projects are still here. */
    readonly ended: boolean;
    /** The renewal kept failing: the subscription is still there and only its payment has to be fixed. */
    readonly overdue?: { readonly planId: string; readonly manageUrl?: string };
}

/**
 * What a signed-in account without a cloud plan sees instead of the app: the plans, and the free desktop app. Rendered
 * by the control plane, with nothing of the app's bundle, so no backend is started for somebody who has not paid.
 */
@injectable()
export class QaapCloudPlanPage {

    contentSecurityPolicy(nonce: string): string {
        return `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    }

    render(view: QaapCloudPlanPageView, nonce: string): string {
        const e = (value: string): string => this.escape(value);
        const texts = {
            checkout: QAAP_BILLING_CHECKOUT_API_PATH,
            confirm: QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH,
            signout: `${QAAP_AUTH_API_PATH}/signout`,
            opening: L('opening', 'Opening checkout…'),
            confirming: L('confirming', 'Confirming your payment…'),
            confirmSlow: L('confirmSlow', 'Your payment is taking longer to arrive. Reload this page in a minute.'),
            failed: L('failed', 'The checkout could not be opened. Try again.'),
        };
        return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${e(L('title', 'Choose a plan'))} · Qaaq</title>
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; }
main { width: 100%; max-width: 720px; padding: 32px 16px; }
h1 { margin: 0 0 8px; font-size: 26px; line-height: 1.2; font-weight: 650; }
h2 { margin: 0; font-size: 16px; font-weight: 600; }
p { margin: 0; }
.muted { color: color-mix(in srgb, CanvasText 65%, transparent); }
.lead { max-width: 56ch; }
.plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin: 24px 0; }
.plan, .desktop { display: flex; flex-direction: column; gap: 12px; padding: 20px; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 12px; }
.price { font-size: 30px; font-weight: 650; line-height: 1; font-variant-numeric: tabular-nums; }
.price small { font-size: 14px; font-weight: 400; }
ul { margin: 0 0 auto; padding: 0; list-style: none; display: grid; gap: 6px; }
button, .button { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 8px 16px; border-radius: 8px; font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid color-mix(in srgb, CanvasText 22%, transparent); background: transparent; color: CanvasText; }
.plan button, .plan .primary { background: CanvasText; color: Canvas; border-color: CanvasText; }
button:disabled { opacity: 0.6; cursor: default; }
:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
.desktop { flex-flow: row wrap; align-items: center; justify-content: space-between; }
.desktop > div { flex: 1 1 260px; }
footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 24px; }
footer button { border: 0; padding-inline: 0; font-weight: 400; text-decoration: underline; }
#status { min-height: 24px; }
#status.error { color: color-mix(in srgb, red 70%, CanvasText); }
</style>
</head>
<body>
<main>
<h1>${e(view.overdue ? L('overdueTitle', 'Your payment did not go through') : view.ended ? L('endedTitle', 'Your plan has ended') : L('heading', 'Choose a plan to use Qaaq in the cloud'))}</h1>
<p class="lead muted">${e(view.overdue
            ? L('overdueLead', 'Update your card to open your projects again. They are still here.')
            : view.ended ? L('endedLead', 'Your projects are still here. Choose a plan to open them again.')
            : L('lead', 'Agents work on your projects from the web and your phone, also with your computer off. Bring your own AI subscription.'))}</p>
<div class="plans">
${QAAP_BILLING_PLANS.filter(plan => isQaapPaidPlanId(plan.id)).map(plan => this.renderPlan(plan, view.overdue)).join('\n')}
</div>
<section class="desktop">
<div><h2>${e(L('desktopTitle', 'Desktop app: free'))}</h2><p class="muted">${e(L('desktopLead', 'Works on your own computer, without the cloud, the web app or the phone.'))}</p></div>
<a class="button" href="/landing/index.html">${e(L('desktopAction', 'Get the desktop app'))}</a>
</section>
<p id="status" role="status" aria-live="polite"></p>
<footer><span class="muted">${e(L('signedIn', 'Signed in as {0}', view.login))}</span><button type="button" id="signout">${e(L('signOut', 'Sign out'))}</button></footer>
</main>
<script nonce="${nonce}">
(() => {
    const t = ${JSON.stringify(texts).replace(/</g, '\\u003c')};
    const status = document.getElementById('status');
    const buttons = [...document.querySelectorAll('button[data-plan]')];
    const say = (text, error) => { status.textContent = text; status.classList.toggle('error', !!error); };
    const post = (path, body) => fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    for (const button of buttons) {
        button.addEventListener('click', async () => {
            buttons.forEach(other => { other.disabled = true; });
            say(t.opening);
            try {
                const answer = await (await post(t.checkout, { planId: button.dataset.plan })).json();
                if (answer.url) { location.assign(answer.url); return; }
            } catch { /* told below */ }
            buttons.forEach(other => { other.disabled = false; });
            say(t.failed, true);
        });
    }
    document.getElementById('signout').addEventListener('click', () => post(t.signout, {}).finally(() => location.assign('/?qaapLogout=1')));
    // Coming back from the back button must not leave the buttons disabled.
    addEventListener('pageshow', event => { if (event.persisted) { buttons.forEach(button => { button.disabled = false; }); say(''); } });
    const query = new URLSearchParams(location.search);
    const checkoutId = query.get('checkout');
    if (query.get('qaapBilling') === 'success' && checkoutId) {
        (async () => {
            say(t.confirming);
            for (let attempt = 0; attempt < 15; attempt++) {
                const response = await post(t.confirm, { checkoutId }).catch(() => undefined);
                if (response && response.ok) { location.replace('/'); return; }
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            say(t.confirmSlow, true);
        })();
    }
})();
</script>
</body>
</html>
`;
    }

    protected renderPlan(plan: QaapBillingPlan, overdue: QaapCloudPlanPageView['overdue']): string {
        const e = (value: string): string => this.escape(value);
        const name = plan.id === 'pro' ? L('planPro', 'Pro') : L('planStarter', 'Starter');
        const memory = plan.memoryOptionsGb.join(L('or', ' or '));
        const rows = [
            L('rowMachine', '{0} GB RAM · {1} vCPU', memory, plan.cpuLimit),
            L('rowStorage', '{0} GB for your projects', plan.storageGb),
            L('rowAgents', '{0} agents at once', plan.maxConcurrentAgents),
        ];
        // Buying the plan they already have is refused: its own payment is what needs fixing.
        const action = overdue?.planId === plan.id
            ? overdue.manageUrl
                ? `<a class="button primary" href="${e(overdue.manageUrl)}">${e(L('updateCard', 'Update your card'))}</a>`
                : `<p class="muted">${e(L('updateCardLater', 'Open the link in the email Whop sent you to update your card.'))}</p>`
            : `<button type="button" data-plan="${plan.id}">${e(L('subscribe', 'Subscribe to {0}', name))}</button>`;
        return `<section class="plan"><h2>${e(name)}</h2>
<p class="price">$${plan.priceUsdMonthly} <small class="muted">${e(L('perMonth', '/ month + tax'))}</small></p>
<ul>${rows.map(row => `<li>${e(row)}</li>`).join('')}</ul>
${action}</section>`;
    }

    protected escape(value: string): string {
        return value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
    }
}

/** Localized text of this page (`theia/qaap/cloudPlan/<key>`). */
function L(key: string, defaultValue: string, ...args: (string | number)[]): string {
    return nls.localize(`theia/qaap/cloudPlan/${key}`, defaultValue, ...args);
}
