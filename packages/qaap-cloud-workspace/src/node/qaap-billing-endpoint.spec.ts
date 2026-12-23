// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { json } from 'body-parser';
import * as express from '@theia/core/shared/express';
import { createQaapTenantBackendAssertion, QAAP_TENANT_BACKEND_ASSERTION_HEADER } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapBillingEndpoint } from './qaap-billing-endpoint';
import { QaapBillingStore } from './qaap-billing-store';

const WHOP_ENV_KEYS = [
    'WHOP_ENV', 'WHOP_API_KEY', 'WHOP_ACCOUNT_ID', 'WHOP_WEBHOOK_SECRET', 'WHOP_VARIANT_STARTER_MONTHLY', 'WHOP_VARIANT_PRO_MONTHLY',
] as const;
const WHOP_ENV = {
    WHOP_API_KEY: 'whop_test_key', WHOP_ACCOUNT_ID: 'biz_qaaq', WHOP_WEBHOOK_SECRET: 'ws_test',
    WHOP_VARIANT_STARTER_MONTHLY: 'plan_starter', WHOP_VARIANT_PRO_MONTHLY: 'plan_pro',
};

const makeRes = (): { statusCode?: number; body?: unknown; status: (code: number) => { json: (b: unknown) => void }; json: (b: unknown) => void } => {
    const res: {
        statusCode?: number;
        body?: unknown;
        status: (code: number) => { json: (b: unknown) => void };
        json: (b: unknown) => void;
    } = {
        status(code: number) {
            res.statusCode = code;
            return { json: (b: unknown) => { res.body = b; } };
        },
        json(b: unknown) {
            res.statusCode = 200;
            res.body = b;
        },
    };
    return res;
};

describe('QaapBillingEndpoint auth gate', () => {

    it('GET returns 401 without a session', async () => {
        const endpoint = Object.create(QaapBillingEndpoint.prototype) as QaapBillingEndpoint;
        Object.assign(endpoint, {
            auth: {
                authenticate: () => ({ kind: 'unauthorized' }),
                resolveUserLogin: () => undefined,
            },
        });
        const res = makeRes();
        await (endpoint as unknown as { handleGet(req: object, response: typeof res): Promise<void> }).handleGet({}, res);
        expect(res.statusCode).to.equal(401);
    });

    describe('dev-activate', () => {
        const ENV_KEYS = [
            'NODE_ENV', 'QAAP_CLOUD_MODE', 'QAAP_SKIP_AUTH', 'QAAP_BILLING_DEV_CHECKOUT', 'QAAP_TENANT_BACKEND_MODE',
            ...WHOP_ENV_KEYS,
        ] as const;
        const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map(key => [key, process.env[key]]));

        beforeEach(() => {
            for (const key of ENV_KEYS) {
                delete process.env[key];
            }
        });

        afterEach(() => {
            for (const [key, value] of savedEnv) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        });

        async function devActivate(skipAuthEnabled: boolean): Promise<{ statusCode?: number; plans: string[] }> {
            const plans: string[] = [];
            const endpoint = Object.create(QaapBillingEndpoint.prototype) as QaapBillingEndpoint;
            Object.assign(endpoint, {
                auth: {
                    authenticate: () => ({ kind: 'authenticated', userLogin: 'mallory' }),
                    resolveUserLogin: () => 'mallory',
                    isSkipAuthEnabled: () => skipAuthEnabled,
                },
                store: {
                    setPlan: async (_login: string, plan: string) => {
                        plans.push(plan);
                        return { login: 'mallory', planId: plan };
                    },
                },
            });
            const res = makeRes();
            await (endpoint as unknown as { handleDevActivate(req: object, response: typeof res): Promise<void> })
                .handleDevActivate({ body: { planId: 'pro' } }, res);
            return { statusCode: res.statusCode, plans };
        }

        it('is refused in production even when QAAP_SKIP_AUTH and QAAP_BILLING_DEV_CHECKOUT are set', async () => {
            process.env.NODE_ENV = 'production';
            process.env.QAAP_SKIP_AUTH = 'true';
            process.env.QAAP_BILLING_DEV_CHECKOUT = '1';
            expect(await devActivate(false)).to.deep.equal({ statusCode: 403, plans: [] });
        });

        it('is refused in a hosted cloud mode with the dev-checkout flag', async () => {
            process.env.QAAP_CLOUD_MODE = 'docker';
            process.env.QAAP_BILLING_DEV_CHECKOUT = 'true';
            expect(await devActivate(true)).to.deep.equal({ statusCode: 403, plans: [] });
        });

        it('is refused on a tenant backend, which runs with NODE_ENV=development and QAAP_CLOUD_MODE=local', async () => {
            process.env.NODE_ENV = 'development';
            process.env.QAAP_CLOUD_MODE = 'local';
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            process.env.QAAP_BILLING_DEV_CHECKOUT = '1';
            expect(await devActivate(true)).to.deep.equal({ statusCode: 403, plans: [] });
        });

        it('ignores a raw QAAP_SKIP_AUTH that the auth guard does not honour', async () => {
            process.env.QAAP_SKIP_AUTH = 'true';
            expect(await devActivate(false)).to.deep.equal({ statusCode: 403, plans: [] });
        });

        it('is refused while Whop billing is configured', async () => {
            Object.assign(process.env, WHOP_ENV);
            expect(await devActivate(true)).to.deep.equal({ statusCode: 403, plans: [] });
        });

        it('still switches plans locally under skip-auth or the dev-checkout flag', async () => {
            expect(await devActivate(true)).to.deep.equal({ statusCode: 200, plans: ['pro'] });
            process.env.QAAP_BILLING_DEV_CHECKOUT = '1';
            expect(await devActivate(false)).to.deep.equal({ statusCode: 200, plans: ['pro'] });
        });
    });
});

describe('QaapBillingEndpoint with Whop', () => {

    const ENV_KEYS = [...WHOP_ENV_KEYS, 'QAAP_PUBLIC_URL', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_TENANT_BACKEND_SECRET', 'QAAP_TENANT_LOGIN', 'QAAP_BILLING_DEFAULT_PLAN'];
    let savedEnv: Map<string, string | undefined>;
    let originalFetch: typeof fetch;
    let directory: string;
    let store: QaapBillingStore;
    let server: http.Server | undefined;
    let running: QaapBillingEndpoint | undefined;
    /** Who is signed in for the next request. */
    let login: string | undefined;

    /** Whop's side: memberships by id, and every call it received. */
    let memberships: Map<string, Record<string, unknown>>;
    let payments: Record<string, unknown>[];
    let calls: Array<{ method: string; path: string; body?: Record<string, unknown>; headers: Headers }>;
    let failing: (method: string, path: string) => boolean;
    let pageSize = 100;
    let pdfUrl: string;

    /** `pageSize` at a time, like Whop. */
    const pageOf = (all: object[], url: URL): object => {
        const from = Number(url.searchParams.get('after') ?? 0);
        const end = from + pageSize;
        return { data: all.slice(from, end), page_info: { has_next_page: end < all.length, end_cursor: String(end) } };
    };

    const whop = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (url.href === 'https://bucket.s3.amazonaws.com/receipt.pdf') {
            return new Response('%PDF-1.7 receipt');
        }
        expect(url.host).to.equal('sandbox-api.whop.com');
        const method = init?.method ?? 'GET';
        const route = url.pathname.replace('/api/v1', '');
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
        calls.push({ method, path: `${route}${url.search}`, body, headers: new Headers(init?.headers) });
        const answer = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status });
        if (failing(method, route)) {
            return answer({ error: { type: 'forbidden', message: 'not allowed' } }, 403);
        }
        const [, id, action] = /^\/memberships\/([^/]+)(\/cancel)?$/.exec(route) ?? [];
        const membership = id ? memberships.get(id) : undefined;
        if (method === 'POST' && route === '/checkout_configurations') {
            return answer({ id: 'ch_1', purchase_url: 'https://sandbox.whop.com/checkout/ch_1' });
        } else if (method === 'GET' && route === '/memberships') {
            return answer(pageOf([...memberships.values()].reverse(), url));
        } else if (method === 'POST' && route.endsWith('/generate_pdf')) {
            return answer({ url: pdfUrl });
        } else if (method === 'GET' && route === '/payments') {
            return answer(pageOf(payments, url));
        } else if (membership) {
            if (method === 'PATCH') {
                Object.assign(membership, body);
            } else if (method === 'POST' && action) {
                membership.status = 'canceled';
            }
            return answer(membership);
        }
        return answer({ message: 'not found' }, 404);
    };

    /** A membership as Whop returns it after a purchase through our checkout. */
    const buy = (id: string, plan: 'starter' | 'pro', options: Record<string, unknown> & { buyer?: string; checkout?: string; day?: number } = {}): Record<string, unknown> => {
        const { buyer = 'octocat', checkout, day = 1, ...rest } = options;
        const membership = {
            id, status: 'active', account: { id: 'biz_qaaq' }, variant_id: `plan_${plan}`, user_id: 'user_1',
            created_at: `2026-12-0${day}T10:00:00.000Z`, current_period_end: '2099-01-01T00:00:00.000Z', cancel_at_period_end: false,
            manage_url: 'https://whop.com/billing/manage/x',
            metadata: { qaapLogin: buyer, planId: plan, ...(checkout ? { qaapCheckout: checkout } : {}) }, ...rest,
        };
        memberships.set(id, membership);
        return membership;
    };

    beforeEach(() => {
        savedEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
        ENV_KEYS.forEach(key => delete process.env[key]);
        Object.assign(process.env, WHOP_ENV, { QAAP_PUBLIC_URL: 'https://qaaq.test' });
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-billing-'));
        store = new QaapBillingStore();
        (store as unknown as { filePath: string }).filePath = path.join(directory, 'billing-accounts.json');
        login = 'octocat';
        memberships = new Map();
        payments = [];
        calls = [];
        pageSize = 100;
        pdfUrl = 'https://bucket.s3.amazonaws.com/receipt.pdf';
        failing = () => false;
        originalFetch = globalThis.fetch;
        globalThis.fetch = whop as typeof fetch;
    });

    afterEach(async () => {
        globalThis.fetch = originalFetch;
        for (const [key, value] of savedEnv) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        running?.onStop();
        running = undefined;
        server = undefined;
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    });

    const request = async (method: string, route: string, body?: string | object, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
        if (!server) {
            const app = express();
            // Mirrors production: upstream `@theia/filesystem` installs a global `json()` before Qaap contributions.
            app.use(json());
            const endpoint = new QaapBillingEndpoint();
            Object.assign(endpoint, {
                store,
                auth: {
                    authenticate: () => login ? { kind: 'authenticated', userLogin: login } : { kind: 'unauthorized' },
                    resolveUserLogin: () => login,
                    isSkipAuthEnabled: () => false,
                },
            });
            endpoint.configure(app);
            server = http.createServer(app);
            endpoint.onStart(server);
            running = endpoint;
            await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        }
        const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
        return new Promise((resolve, reject) => {
            const outgoing = http.request({
                host: '127.0.0.1', port: (server!.address() as AddressInfo).port, method, path: `/qaap/api/billing${route}`, agent: false,
                headers: { 'content-type': 'application/json', ...headers },
            }, response => {
                let text = '';
                response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => {
                    let parsed: unknown = text;
                    try { parsed = JSON.parse(text); } catch { /* plain text */ }
                    resolve({ status: response.statusCode ?? 0, body: parsed });
                });
            });
            outgoing.once('error', reject);
            outgoing.end(payload);
        });
    };

    const sign = (payload: string, options: { secret?: string; id?: string; seconds?: number } = {}): Record<string, string> => {
        const id = options.id ?? 'msg_1';
        const timestamp = String(options.seconds ?? Math.floor(Date.now() / 1000));
        const signature = crypto.createHmac('sha256', options.secret ?? 'ws_test').update(`${id}.${timestamp}.${payload}`).digest('base64');
        return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` };
    };
    const deliver = (type: string, data: object, options: Parameters<typeof sign>[1] = {}): Promise<{ status: number; body: any }> => {
        // Pretty-printed: re-serialising a parsed body would not reproduce these bytes.
        const payload = JSON.stringify({ type, data }, undefined, 2) + '\n';
        return request('POST', '/webhook', payload, sign(payload, options));
    };
    const planOf = async (user = 'octocat'): Promise<string> => (await store.getOrCreateAccount(user)).planId;
    const writes = (): string[] => calls.filter(call => call.method !== 'GET').map(call => `${call.method} ${call.path}`);

    describe('checkout', () => {
        it('stamps the signed-in login, never one from the browser, and returns to the public origin', async () => {
            const { status, body } = await request('POST', '/checkout', { planId: 'pro', login: 'mallory', metadata: { qaapLogin: 'mallory' } }, { origin: 'https://evil.example' });
            expect(status).to.equal(200);
            expect(body.url).to.equal('https://sandbox.whop.com/checkout/ch_1');
            const sent = calls[0].body as { variant_id: string; account_id: string; redirect_url: string; metadata: Record<string, string> };
            expect(sent).to.include({ account_id: 'biz_qaaq', variant_id: 'plan_pro' });
            expect(sent.metadata).to.deep.equal({ qaapLogin: 'octocat', planId: 'pro', qaapCheckout: body.checkoutId });
            expect(sent.redirect_url).to.equal(`https://qaaq.test/?qaapBilling=success&plan=pro&checkout=${body.checkoutId}`);
            expect(calls[0].headers.get('authorization')).to.equal('Bearer whop_test_key');
            expect(calls[0].headers.get('api-version-date')).to.match(/^2026-/);
        });

        it('refuses the plan already paid for, an unknown plan, and a server without Whop', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            expect((await request('POST', '/checkout', { planId: 'pro' })).status).to.equal(409);
            expect((await request('POST', '/checkout', { planId: 'team' })).status).to.equal(400);
            expect((await request('POST', '/checkout', { planId: 'free' })).status).to.equal(400);
            delete process.env.WHOP_ACCOUNT_ID;
            expect((await request('POST', '/checkout', { planId: 'starter' })).body.error).to.equal('checkout_not_configured');
            expect(writes()).to.deep.equal([]);
        });

        it('hands the browser no page outside Whop', async () => {
            const original = globalThis.fetch;
            globalThis.fetch = (async () => new Response(JSON.stringify({ purchase_url: 'https://whop.com.evil.example/pay' }))) as typeof fetch;
            try {
                expect((await request('POST', '/checkout', { planId: 'pro' })).status).to.equal(500);
            } finally {
                globalThis.fetch = original;
            }
        });
    });

    describe('return from the checkout', () => {
        const CHECKOUT = '0f8fad5b-d9cb-469f-a165-70867728950e';

        it('applies the purchase without waiting for the webhook, once Whop has it', async () => {
            expect((await request('POST', '/confirm-checkout', { checkoutId: CHECKOUT })).status).to.equal(409);
            buy('mem_other', 'starter', { buyer: 'ada', checkout: 'another' });
            buy('mem_1', 'pro', { checkout: CHECKOUT });
            const { status, body } = await request('POST', '/confirm-checkout', { checkoutId: CHECKOUT });
            expect(status).to.equal(200);
            expect(body.entitlements.planId).to.equal('pro');
            expect(await planOf()).to.equal('pro');
        });

        it('refuses the purchase of somebody else and anything that is not one of our ids', async () => {
            buy('mem_1', 'pro', { buyer: 'ada', checkout: CHECKOUT });
            expect((await request('POST', '/confirm-checkout', { checkoutId: CHECKOUT })).status).to.equal(403);
            expect((await request('POST', '/confirm-checkout', { checkoutId: '../payments' })).status).to.equal(400);
            expect(await planOf()).to.equal('free');
        });
    });

    describe('webhook', () => {
        it('reads the membership again and grants the plan of its price to the login stamped at checkout', async () => {
            buy('mem_1', 'pro');
            // The payload is not trusted: it claims another buyer and another state.
            const { status, body } = await deliver('membership.activated', { id: 'mem_1', status: 'canceled', metadata: { qaapLogin: 'mallory' } });
            expect([status, body]).to.deep.equal([200, { received: true }]);
            expect([await planOf(), await planOf('mallory')]).to.deep.equal(['pro', 'free']);
        });

        it('refuses a wrong secret, a changed body, an old or missing signature, and calls nothing', async () => {
            buy('mem_1', 'pro');
            const payload = JSON.stringify({ type: 'membership.activated', data: { id: 'mem_1' } });
            for (const headers of [
                sign(payload, { secret: 'ws_other' }), sign(payload.replace('mem_1', 'mem_2')),
                sign(payload, { seconds: Math.floor(Date.now() / 1000) - 301 }), {},
                { ...sign(payload), 'webhook-id': 'msg_2' },
            ]) {
                expect((await request('POST', '/webhook', payload, headers as Record<string, string>)).status).to.equal(400);
            }
            expect(calls).to.deep.equal([]);
            expect(await planOf()).to.equal('free');
        });

        it('applies a delivery once, and lets Whop retry one that failed', async () => {
            buy('mem_1', 'pro');
            failing = () => true;
            expect((await deliver('membership.activated', { id: 'mem_1' })).status).to.equal(500);
            failing = () => false;
            expect((await deliver('membership.activated', { id: 'mem_1' })).body).to.deep.equal({ received: true });
            const reads = calls.length;
            expect((await deliver('membership.activated', { id: 'mem_1' })).body).to.deep.equal({ received: true, duplicate: true });
            expect(calls).to.have.length(reads);
        });

        it('drops to Free while a renewal fails and when the subscription ends, and back when it is paid', async () => {
            const membership = buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            const plans: string[] = [];
            for (const [index, status] of ['past_due', 'active', 'expired'].entries()) {
                membership.status = status;
                await deliver(index === 0 ? 'payment.failed' : 'membership.updated', index === 0 ? { id: 'pay_1', membership_id: 'mem_1' } : { id: 'mem_1' }, { id: `msg_${index + 2}` });
                plans.push(await planOf());
            }
            expect(plans).to.deep.equal(['free', 'pro', 'free']);
        });

        it('ignores purchases that did not come from this server', async () => {
            buy('mem_link', 'pro', { metadata: {} });
            buy('mem_elsewhere', 'pro', { account: { id: 'biz_other' } });
            for (const [index, id] of ['mem_link', 'mem_elsewhere'].entries()) {
                expect((await deliver('membership.activated', { id }, { id: `msg_${index}` })).status).to.equal(200);
            }
            expect((await deliver('refund.created', { id: 'ref_1' }, { id: 'msg_9' })).status).to.equal(200);
            expect(await planOf()).to.equal('free');
        });
    });

    describe('changing plan', () => {
        it('moves to the newer purchase, ends the old one, and never goes back to it', async () => {
            buy('mem_old', 'starter');
            await deliver('membership.activated', { id: 'mem_old' });
            buy('mem_new', 'pro', { day: 2 });
            await deliver('membership.activated', { id: 'mem_new' }, { id: 'msg_2' });
            expect(writes()).to.deep.equal(['POST /memberships/mem_old/cancel']);
            // Late events of the old one, whatever they say.
            for (const [index, status] of ['canceled', 'active'].entries()) {
                memberships.get('mem_old')!.status = status;
                await deliver('membership.updated', { id: 'mem_old' }, { id: `msg_late_${index}` });
            }
            const account = await store.getOrCreateAccount('octocat');
            expect(account).to.include({ planId: 'pro', subscriptionId: 'mem_new', provider: 'whop' });
        });

        it('keeps the new plan when the old subscription could not be ended', async () => {
            buy('mem_old', 'starter');
            await deliver('membership.activated', { id: 'mem_old' });
            buy('mem_new', 'pro', { day: 2 });
            failing = method => method === 'POST';
            expect((await deliver('membership.activated', { id: 'mem_new' }, { id: 'msg_2' })).status).to.equal(200);
            expect(await planOf()).to.equal('pro');
            expect((await store.getOrCreateAccount('octocat')).subscriptionsToEnd).to.deep.equal(['mem_old']);
            // Whop answers again: the old one stops billing, once.
            failing = () => false;
            calls = [];
            await running!.reconcile();
            await running!.reconcile();
            expect(writes()).to.deep.equal(['POST /memberships/mem_old/cancel']);
            const account = await store.getOrCreateAccount('octocat');
            expect(account).to.include({ planId: 'pro', subscriptionId: 'mem_new' });
            expect(account.subscriptionsToEnd).to.equal(undefined);
        });
    });

    describe('without the webhook', () => {
        it('applies a purchase, a failed payment and an end that were never announced', async () => {
            await request('GET', '');
            const membership = buy('mem_1', 'pro');
            buy('mem_link', 'pro', { metadata: {} });
            const plans: string[] = [];
            for (const status of ['active', 'past_due', 'active', 'expired']) {
                membership.status = status;
                await running!.reconcile();
                plans.push(await planOf());
            }
            expect(plans).to.deep.equal(['pro', 'free', 'pro', 'free']);
            expect(writes()).to.deep.equal([]);
        });

        it('finds every purchase, however many there are, and leaves each buyer paying for one', async () => {
            pageSize = 2;
            buy('mem_a', 'starter');
            await deliver('membership.activated', { id: 'mem_a' });
            // Never announced: two more of the same buyer, and one of somebody else.
            buy('mem_b', 'starter', { day: 2 });
            buy('mem_ada', 'pro', { day: 2, buyer: 'ada' });
            buy('mem_c', 'pro', { day: 3 });
            await running!.reconcile();
            expect(await store.getOrCreateAccount('octocat')).to.include({ planId: 'pro', subscriptionId: 'mem_c' });
            expect(await planOf('ada')).to.equal('pro');
            expect(writes().sort()).to.deep.equal(['POST /memberships/mem_a/cancel', 'POST /memberships/mem_b/cancel']);
        });

        it('ends an older purchase that turns up after the newer one', async () => {
            buy('mem_new', 'pro', { day: 3 });
            await deliver('membership.activated', { id: 'mem_new' });
            buy('mem_old', 'starter', { day: 2 });
            await running!.reconcile();
            expect(writes()).to.deep.equal(['POST /memberships/mem_old/cancel']);
            const account = await store.getOrCreateAccount('octocat');
            expect(account).to.include({ planId: 'pro', subscriptionId: 'mem_new' });
            expect(account.subscriptionsToEnd).to.equal(undefined);
        });

        it('changes no plan while Whop does not answer', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            failing = () => true;
            const warn = console.warn;
            console.warn = () => undefined;
            try {
                await running!.reconcile();
            } finally {
                console.warn = warn;
            }
            expect(await planOf()).to.equal('pro');
        });
    });

    describe('cancel', () => {
        it('stops the renewal and keeps the plan until the paid period ends', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            const { status, body } = await request('POST', '/cancel', {});
            expect(status).to.equal(200);
            expect(body.entitlements.planId).to.equal('pro');
            expect(calls.find(call => call.method === 'PATCH')).to.deep.include({ path: '/memberships/mem_1', body: { cancel_at_period_end: true } });
            expect((await request('GET', '/details')).body).to.deep.include({ endsAt: '2099-01-01T00:00:00.000Z' }).and.not.to.have.property('renewsAt');
        });

        it('answers 404 without a subscription and 502 when Whop refuses', async () => {
            expect((await request('POST', '/cancel', {})).status).to.equal(404);
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            failing = () => true;
            expect((await request('POST', '/cancel', {})).status).to.equal(502);
            expect(await planOf()).to.equal('pro');
        });
    });

    describe('details', () => {
        it('reads the renewal, the card and the payments of the account\'s own subscription only', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            const paid = { id: 'pay_1', membership_id: 'mem_1', status: 'paid', paid_at: '2026-12-01T10:00:00Z', total: { amount: '12.00', currency: 'usd' },
                payment_instrument: { card: { brand: 'visa', last4: '4242', exp_month: 10, exp_year: 2031 } } };
            payments = [
                paid,
                { ...paid, id: 'pay_other', membership_id: 'mem_2' },
                { ...paid, id: 'pay_draft', status: 'draft' },
                { ...paid, id: 'pay_failed', status: 'open', paid_at: null, created_at: '2026-12-20T10:00:00Z' },
            ];
            const { body } = await request('GET', '/details?membership_id=mem_2');
            expect(body).to.deep.equal({
                renewsAt: '2099-01-01T00:00:00.000Z',
                manageUrl: 'https://whop.com/billing/manage/x',
                paymentMethod: { brand: 'visa', last4: '4242', expiryMonth: 10, expiryYear: 2031 },
                invoices: [
                    { id: 'pay_failed', date: '2026-12-20T10:00:00.000Z', totalAmount: 12, currency: 'USD', status: 'unpaid' },
                    { id: 'pay_1', date: '2026-12-01T10:00:00.000Z', totalAmount: 12, currency: 'USD', status: 'paid', pdfPath: '/qaap/api/billing/invoice-pdf?id=pay_1' },
                ],
            });
            expect(calls.filter(call => call.path.startsWith('/payments')).every(call => call.path.includes('user_id=user_1'))).to.equal(true);
        });

        it('shows what the card was charged, its tax, and the payments of an earlier plan, but not of another account', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            const charged = {
                id: 'pay_eur', membership_id: 'mem_1', status: 'paid', paid_at: '2026-12-02T10:00:00Z', total: { amount: '14.52', currency: 'usd' },
                amount_charged: { amount: '13.88', currency: 'eur' },
                tax: { amount: { amount: '2.52', currency: 'usd' }, charged_amount: { amount: '2.41', currency: 'eur' } },
            };
            payments = [
                charged,
                { ...charged, id: 'pay_before', membership_id: 'mem_0', paid_at: '2026-11-02T10:00:00Z', metadata: { qaapLogin: 'octocat' } },
                { ...charged, id: 'pay_ada', membership_id: 'mem_9', metadata: { qaapLogin: 'ada' } },
            ];
            const { body } = await request('GET', '/details');
            expect(body.invoices.map((invoice: Record<string, unknown>) => [invoice.id, invoice.totalAmount, invoice.currency, invoice.taxAmount]))
                .to.deep.equal([['pay_eur', 13.88, 'EUR', 2.41], ['pay_before', 13.88, 'EUR', 2.41]]);
            memberships.get('mem_1')!.status = 'canceled';
            await deliver('membership.updated', { id: 'mem_1' }, { id: 'msg_2' });
            const ended = (await request('GET', '/details')).body;
            expect([ended.invoices.map((invoice: { id: string }) => invoice.id), ended.paymentMethod]).to.deep.equal([['pay_before'], undefined]);
        });

        it('finds the payments of this account behind those of another one the same buyer pays for', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            const paid = { membership_id: 'mem_9', status: 'paid', paid_at: '2026-12-20T10:00:00Z', total: { amount: '12.00', currency: 'usd' }, metadata: { qaapLogin: 'ada' } };
            payments = [
                ...Array.from({ length: 5 }, (_, index) => ({ ...paid, id: `pay_ada_${index}` })),
                { ...paid, id: 'pay_1', membership_id: 'mem_1', paid_at: '2026-12-01T10:00:00Z', metadata: { qaapLogin: 'octocat' } },
            ];
            pageSize = 2;
            expect((await request('GET', '/details')).body.invoices.map((invoice: { id: string }) => invoice.id)).to.deep.equal(['pay_1']);
            expect((await request('GET', '/invoice-pdf?id=pay_1')).status).to.equal(200);
        });

        it('downloads the receipt of an own payment, from Whop\'s storage only', async () => {
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            const paid = { id: 'pay_1', membership_id: 'mem_1', status: 'paid', paid_at: '2026-12-01T10:00:00Z', total: { amount: '12.00', currency: 'usd' } };
            payments = [paid, { ...paid, id: 'pay_other', membership_id: 'mem_2' }];
            const own = await request('GET', '/invoice-pdf?id=pay_1');
            expect([own.status, own.body]).to.deep.equal([200, '%PDF-1.7 receipt']);
            for (const query of ['?id=pay_other', '?id=../payments', '', '?id=pay_1&id=pay_other']) {
                expect((await request('GET', `/invoice-pdf${query}`)).status).to.equal(404);
            }
            expect(writes().filter(call => call.includes('generate_pdf'))).to.deep.equal(['POST /payments/pay_1/generate_pdf']);
            const warn = console.warn;
            console.warn = () => undefined;
            try {
                for (const url of ['http://169.254.169.254/latest', 'https://amazonaws.com.evil.example/x.pdf']) {
                    pdfUrl = url;
                    expect((await request('GET', '/invoice-pdf?id=pay_1')).status).to.equal(502);
                }
            } finally {
                console.warn = warn;
            }
            login = undefined;
            expect((await request('GET', '/invoice-pdf?id=pay_1')).status).to.equal(401);
        });

        it('leaves out what Whop refuses, and answers an empty object without a subscription', async () => {
            expect((await request('GET', '/details')).body).to.deep.equal({});
            buy('mem_1', 'pro');
            await deliver('membership.activated', { id: 'mem_1' });
            failing = (_method, route) => route === '/payments';
            expect((await request('GET', '/details')).body).to.have.all.keys('renewsAt', 'manageUrl');
        });

        it('reports the space the projects take, and nothing when there are none or it cannot be measured', async () => {
            const measured = async (usageBytes: () => Promise<number | undefined>): Promise<unknown> => {
                const endpoint = new QaapBillingEndpoint();
                Object.assign(endpoint, { store, storage: { usageBytes }, auth: { authenticate: () => ({ kind: 'authenticated' }), resolveUserLogin: () => 'octocat' } });
                const res = makeRes();
                await (endpoint as unknown as { handleDetails(req: object, response: typeof res): Promise<void> }).handleDetails({}, res);
                return res.body;
            };
            expect(await measured(async () => 3 * 1024 ** 3)).to.deep.equal({ storageUsedBytes: 3 * 1024 ** 3 });
            expect(await measured(async () => 0)).to.deep.equal({});
            expect(await measured(async () => { throw new Error('du failed'); })).to.deep.equal({});
        });

        it('needs a session for everything but the webhook', async () => {
            login = undefined;
            for (const [method, route] of [['GET', ''], ['GET', '/details'], ['POST', '/checkout'], ['POST', '/confirm-checkout'], ['POST', '/cancel'], ['POST', '/dev-activate']]) {
                expect((await request(method, route, method === 'POST' ? {} : undefined)).status, route).to.equal(401);
            }
            expect(calls).to.deep.equal([]);
        });
    });

    describe('in a tenant backend', () => {
        const SECRET = 's'.repeat(32);
        const assertion = (planId: string | undefined, secret = SECRET, tenantLogin = 'octocat'): Record<string, string> => ({
            [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: createQaapTenantBackendAssertion({ tenantLogin, user: { login: tenantLogin } as never, githubAccessToken: 'gho_x', planId }, secret),
        });

        beforeEach(() => Object.assign(process.env, { QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_BACKEND_SECRET: SECRET, QAAP_TENANT_LOGIN: 'octocat' }));

        it('serves no billing route and takes the plan from the control plane, in both directions', async () => {
            expect((await request('GET', '', undefined, assertion('pro'))).status).to.equal(404);
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(await planOf()).to.equal('pro');
            expect(store.maxConcurrentAgentsForOwner('octocat')).to.equal(4);
            await request('GET', '', undefined, assertion('free'));
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(await planOf()).to.equal('free');
            expect(store.maxConcurrentAgentsForOwner('octocat')).to.equal(1);
        });

        it('takes the plan from a WebSocket handshake too', async () => {
            await request('GET', '');
            server!.on('upgrade', (_request, socket) => socket.destroy());
            await new Promise<void>(resolve => http.request({
                host: '127.0.0.1', port: (server!.address() as AddressInfo).port, path: '/services', agent: false,
                headers: { connection: 'Upgrade', upgrade: 'websocket', ...assertion('pro') },
            }).once('error', () => resolve()).end());
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(await planOf()).to.equal('pro');
        });

        it('ignores an unsigned, foreign or unknown plan', async () => {
            for (const headers of [assertion('pro', 'x'.repeat(32)), assertion('pro', SECRET, 'mallory'), assertion('enterprise'), assertion(undefined), {}]) {
                await request('GET', '', undefined, headers as Record<string, string>);
            }
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(await planOf()).to.equal('free');
        });
    });
});
