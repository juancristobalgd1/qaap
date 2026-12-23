#!/usr/bin/env node
// Creates what Qaap sells on Whop: one product, the Starter and Pro monthly prices and the webhook. Prints the
// variables for .env on stdout (the API key is never printed) and what it does on stderr. Run it once per environment.
//
//   WHOP_ENV=sandbox WHOP_API_KEY=… WHOP_ACCOUNT_ID=biz_… node scripts/qaap-whop-setup.mjs https://qaaq.dev
import { pathToFileURL } from 'node:url';

const API_VERSION = '2026-12-16-2';
export const PLANS = [
    { env: 'WHOP_VARIANT_STARTER_MONTHLY', title: 'Starter', price: 4.99 },
    { env: 'WHOP_VARIANT_PRO_MONTHLY', title: 'Pro', price: 12 },
];
export const EVENTS = ['membership.activated', 'membership.updated', 'payment.succeeded', 'payment.failed'];

export async function setupWhop({ env, origin, fetchImpl = fetch, log = message => console.error(message) }) {
    const key = env.WHOP_API_KEY?.trim();
    const account = env.WHOP_ACCOUNT_ID?.trim();
    const production = /^prod(uction)?$/i.test(env.WHOP_ENV?.trim() ?? '');
    if (!key || !/^biz_\w+$/.test(account ?? '') || !/^https:\/\/[^/]+$/.test(origin ?? '')) {
        throw new Error('Needs WHOP_API_KEY, WHOP_ACCOUNT_ID=biz_… and the https origin of the app.');
    }
    const base = production ? 'https://api.whop.com/api/v1' : 'https://sandbox-api.whop.com/api/v1';
    const post = async (path, body) => {
        const response = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'api-version-date': API_VERSION },
            body: JSON.stringify(body),
        });
        const answer = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(`${path} answered ${response.status}: ${answer?.error?.message ?? answer?.message ?? 'no message'}`);
        }
        return answer;
    };
    log(`Whop ${production ? 'PRODUCTION (real money)' : 'sandbox'}, business ${account}`);
    // Hidden: sold from inside the app, not listed on Whop's marketplace.
    const product = await post('/products', { account_id: account, title: 'Qaaq', visibility: 'hidden' });
    log(`product ${product.id}`);
    const lines = [`WHOP_ENV=${production ? 'prod' : 'sandbox'}`, `WHOP_ACCOUNT_ID=${account}`];
    for (const plan of PLANS) {
        const variant = await post('/variants', {
            account_id: account, product_id: product.id, title: plan.title, billing_type: 'renewal',
            renewal_price: plan.price, billing_period: 30, currency: 'usd', visibility: 'hidden',
        });
        log(`${plan.title} $${plan.price} / 30 days: ${variant.id}`);
        lines.push(`${plan.env}=${variant.id}`);
    }
    const webhook = await post('/webhooks', {
        url: `${origin}/qaap/api/billing/webhook`, events: EVENTS, api_version_date: API_VERSION, resource_id: account, enabled: true,
    });
    log(`webhook ${webhook.id} → ${webhook.url}`);
    lines.push(`WHOP_WEBHOOK_SECRET=${webhook.webhook_secret}`);
    return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    setupWhop({ env: process.env, origin: process.argv[2] }).then(
        lines => console.log(lines.join('\n')),
        error => { console.error(error.message); process.exitCode = 1; });
}
