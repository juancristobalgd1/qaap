import assert from 'node:assert/strict';
import test from 'node:test';
import { setupWhop } from './qaap-whop-setup.mjs';

const env = { WHOP_API_KEY: 'secret_key', WHOP_ACCOUNT_ID: 'biz_1' };

const fakeWhop = (calls, fail) => async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (path === fail) {
        return new Response(JSON.stringify({ error: { message: 'missing permission' } }), { status: 403 });
    }
    const id = { '/products': 'prod_1', '/variants': `plan_${body.title}`, '/webhooks': 'hook_1' }[path];
    return new Response(JSON.stringify({ id, url: body.url, webhook_secret: 'ws_1' }));
};

test('creates the product, both monthly prices and the webhook in the sandbox, and never prints the key', async () => {
    const calls = [];
    const logged = [];
    const lines = await setupWhop({ env, origin: 'https://qaaq.test', fetchImpl: fakeWhop(calls), log: line => logged.push(line) });
    assert.deepEqual(lines, [
        'WHOP_ENV=sandbox', 'WHOP_ACCOUNT_ID=biz_1', 'WHOP_VARIANT_STARTER_MONTHLY=plan_Starter', 'WHOP_VARIANT_PRO_MONTHLY=plan_Pro', 'WHOP_WEBHOOK_SECRET=ws_1',
    ]);
    assert.ok(calls.every(call => call.url.startsWith('https://sandbox-api.whop.com/')));
    assert.deepEqual(calls.filter(call => call.url.endsWith('/variants')).map(({ body }) => [body.renewal_price, body.billing_period, body.billing_type, body.currency, body.product_id]),
        [[4.99, 30, 'renewal', 'usd', 'prod_1'], [12, 30, 'renewal', 'usd', 'prod_1']]);
    assert.equal(calls.at(-1).body.url, 'https://qaaq.test/qaap/api/billing/webhook');
    assert.ok(![...logged, ...lines].join('\n').includes('secret_key'));
});

test('uses the real-money API only when asked, and refuses incomplete input', async () => {
    const calls = [];
    await setupWhop({ env: { ...env, WHOP_ENV: 'prod' }, origin: 'https://qaaq.test', fetchImpl: fakeWhop(calls), log: () => undefined });
    assert.ok(calls.every(call => call.url.startsWith('https://api.whop.com/')));
    for (const [badEnv, origin] of [[{ ...env, WHOP_API_KEY: '' }, 'https://qaaq.test'], [{ ...env, WHOP_ACCOUNT_ID: 'x' }, 'https://qaaq.test'], [env, 'http://qaaq.test'], [env, undefined]]) {
        await assert.rejects(setupWhop({ env: badEnv, origin, fetchImpl: () => assert.fail('no call expected') }));
    }
});

test('says which step Whop refused', async () => {
    await assert.rejects(setupWhop({ env, origin: 'https://qaaq.test', fetchImpl: fakeWhop([], '/webhooks'), log: () => undefined }), /\/webhooks answered 403: missing permission/);
});
