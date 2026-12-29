// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapBillingStore } from './qaap-billing-store';

import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';

function makeStore(filePath: string): QaapBillingStore {
    const store = Object.create(QaapBillingStore.prototype) as QaapBillingStore;
    Object.assign(store, {
        filePath,
        writeChain: Promise.resolve(),
        entitlementsCache: new Map(),
    });
    return store;
}

describe('QaapBillingStore', () => {
    let tmpDir: string;
    let filePath: string;
    const savedDefault = process.env.QAAP_BILLING_DEFAULT_PLAN;
    const savedConcurrent = process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-billing-'));
        filePath = path.join(tmpDir, 'billing-accounts.json');
        delete process.env.QAAP_BILLING_DEFAULT_PLAN;
        delete process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER;
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (savedDefault === undefined) {
            delete process.env.QAAP_BILLING_DEFAULT_PLAN;
        } else {
            process.env.QAAP_BILLING_DEFAULT_PLAN = savedDefault;
        }
        if (savedConcurrent === undefined) {
            delete process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER;
        } else {
            process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER = savedConcurrent;
        }
    });

    it('defaults new users to Starter with the catalog allowances', async () => {
        const entitlements = await makeStore(filePath).getEntitlements('alice');
        expect(entitlements).to.deep.include({
            planId: 'starter',
            priceUsdMonthly: 4.99,
            storageGb: 10,
            maxActiveRepos: -1,
            maxConcurrentAgents: 2,
            idlePauseMinutes: 30,
        });
    });

    it('gives new accounts no cloud plan where plans are sold, keeps the ones that exist, and always lets operators in', async () => {
        const store = makeStore(filePath);
        await store.getOrCreateAccount('early');
        const whop = { WHOP_API_KEY: 'k', WHOP_ACCOUNT_ID: 'biz_1', WHOP_VARIANT_STARTER_MONTHLY: 'plan_s', WHOP_VARIANT_PRO_MONTHLY: 'plan_p' };
        const saved = [...Object.keys(whop), 'QAAP_OPERATOR_LOGINS'].map(key => [key, process.env[key]] as const);
        Object.assign(process.env, whop);
        try {
            expect(store.maxConcurrentAgentsForOwner('new')).to.equal(1);
            expect((await store.getEntitlements('new')).planId).to.equal('free');
            expect((await store.getEntitlements('early')).planId).to.equal('starter');
            expect([await store.hasCloudAccess('new'), await store.hasCloudAccess('early')]).to.deep.equal([false, true]);
            process.env.QAAP_OPERATOR_LOGINS = 'boss, New';
            expect([await store.hasCloudAccess('new'), await store.hasCloudAccess('stranger')]).to.deep.equal([true, false]);
            process.env.QAAP_BILLING_DEFAULT_PLAN = 'pro';
            expect((await store.getEntitlements('invited')).planId).to.equal('pro');
        } finally {
            for (const [key, value] of saved) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });

    it('setPlan upgrades to Pro and records the provider-neutral subscription references', async () => {
        const store = makeStore(filePath);
        await store.getOrCreateAccount('alice');
        const next = await store.setPlan('alice', 'pro', {
            customerId: 'cus_test',
            subscriptionId: 'sub_test',
        });
        expect(next.planId).to.equal('pro');
        expect(next.customerId).to.equal('cus_test');
        expect(next.subscriptionId).to.equal('sub_test');
        expect(store.maxConcurrentAgentsForOwner('Alice')).to.equal(4);
    });

    it('normalizes login casing so Alice and alice share one account', async () => {
        const store = makeStore(filePath);
        await store.setPlan('Alice', 'pro');
        const entitlements = await store.getEntitlements('alice');
        expect(entitlements.planId).to.equal('pro');
        expect(entitlements.maxConcurrentAgents).to.equal(4);
        expect(entitlements.storageGb).to.equal(30);
        expect(entitlements.storageGb).to.equal(30);
        expect(entitlements.memoryOptionsGb).to.deep.equal([2, 4]);
    });

    it('applies no plan limit in the desktop app, only the operator ceiling', async () => {
        const saved = process.env.QAAP_DESKTOP;
        process.env.QAAP_DESKTOP = '1';
        try {
            const store = makeStore(filePath);
            await store.setPlan('alice', 'starter');
            expect(store.maxConcurrentAgentsForOwner('alice')).to.equal(Number.POSITIVE_INFINITY);
            process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER = '3';
            expect(store.maxConcurrentAgentsForOwner('alice')).to.equal(3);
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_DESKTOP;
            } else {
                process.env.QAAP_DESKTOP = saved;
            }
        }
    });

    it('honours the operator concurrency ceiling below the plan cap', async () => {
        process.env.QAAP_MAX_CONCURRENT_AGENTS_PER_USER = '3';
        const store = makeStore(filePath);
        await store.setPlan('alice', 'pro');
        expect(store.maxConcurrentAgentsForOwner('alice')).to.equal(3);
    });

    it('warms peek entitlements and caps concurrency to the plan', async () => {
        const store = makeStore(filePath);
        expect(store.maxConcurrentAgentsForOwner('alice')).to.equal(2);
        await store.getOrCreateAccount('alice');
        expect(store.peekEntitlements('alice')?.planId).to.equal('starter');
        expect(store.maxConcurrentAgentsForOwner('alice')).to.equal(2);
        expect(store.canRaiseConcurrentAgents('alice')).to.equal(true);
        await store.setPlan('alice', 'pro');
        expect(store.maxConcurrentAgentsForOwner('alice')).to.equal(4);
        expect(store.canRaiseConcurrentAgents('alice')).to.equal(false);
    });

    it('maps a legacy team record to pro and drops its retired credit and runtime meters', async () => {
        fs.writeFileSync(filePath, JSON.stringify({
            Bob: {
                login: 'Bob',
                planId: 'team',
                includedCreditsRemaining: 10000,
                purchasedCredits: 5,
                includedRuntimeMinutesRemaining: 30000,
                purchasedRuntimeMinutes: 120,
                periodStart: '2026-08-01T00:00:00.000Z',
                updatedAt: '2026-08-01T00:00:00.000Z',
            },
        }));
        const store = makeStore(filePath);
        const account = await store.getOrCreateAccount('bob');
        expect(account.planId).to.equal('pro');
        expect(account).to.not.have.property('includedCreditsRemaining');
        expect(account).to.not.have.property('purchasedRuntimeMinutes');
        const entitlements = await store.getEntitlements('bob');
        expect(entitlements.planId).to.equal('pro');
        expect(entitlements.maxConcurrentAgents).to.equal(4);
        expect(entitlements).to.not.have.property('creditsRemaining');
        expect(entitlements).to.not.have.property('canStartAgent');
    });

    it('drops a subscription of an earlier payment provider, and the plan it paid for', async () => {
        const store = makeStore(filePath);
        for (const provider of ['airwallex', 'stripe']) {
            (store as unknown as { writeAccount(login: string, account: object): void }).writeAccount('carol', {
                login: 'carol', planId: 'pro', updatedAt: '2026-09-01T00:00:00.000Z', provider, customerId: 'cus_old', subscriptionId: 'sub_old', subscriptionStatus: 'active',
            });
            const account = await store.getOrCreateAccount('carol');
            expect(account.planId).to.equal('starter');
            expect([account.provider, account.subscriptionId, account.customerId, account.subscriptionStatus]).to.deep.equal([undefined, undefined, undefined, undefined]);
        }
    });

    describe('subscription lifecycle', () => {
        const active = { status: 'active' as const, planId: 'pro' as const, subscriptionId: 'sub_1', customerId: 'cus_1' };

        it('keeps the cloud open for a week while a renewal fails, and closes it until it is paid', async () => {
            const store = makeStore(filePath);
            const start = Date.parse('2026-12-01T00:00:00Z');
            const day = 24 * 60 * 60 * 1000;
            await store.applySubscription('alice', { ...active, eventCreated: 100 });
            await store.applySubscription('alice', { status: 'past_due', subscriptionId: 'sub_1', eventCreated: 200 }, new Date(start));
            // Whop says it again at every retry: the week counts from the first failure.
            const again = await store.applySubscription('alice', { status: 'past_due', subscriptionId: 'sub_1', eventCreated: 300 }, new Date(start + 5 * day));
            expect(again.account).to.include({ planId: 'pro', subscriptionId: 'sub_1', subscriptionStatus: 'past_due', pastDueSince: '2026-12-01T00:00:00.000Z' });
            expect([await store.hasCloudAccess('alice', start + 6 * day), await store.hasCloudAccess('alice', start + 7 * day)]).to.deep.equal([true, false]);
            const paid = await store.applySubscription('alice', { ...active, eventCreated: 400 });
            expect(paid.account.pastDueSince).to.equal(undefined);
            expect(await store.hasCloudAccess('alice', start + 30 * day)).to.equal(true);
        });

        it('keeps the current plan on a pending state', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('alice', { ...active, eventCreated: 100 });
            const pending = await store.applySubscription('alice', { status: 'pending', subscriptionId: 'sub_1', eventCreated: 200 });
            expect(pending.applied).to.equal(true);
            expect(pending.account.planId).to.equal('pro');
        });

        it('ends the cloud plan and clears the subscription id when canceled', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('alice', { ...active, eventCreated: 100 });
            const canceled = await store.applySubscription('alice', { status: 'canceled', subscriptionId: 'sub_1', eventCreated: 200 });
            expect(canceled.account.planId).to.equal('free');
            expect(await store.hasCloudAccess('alice')).to.equal(false);
            expect(canceled.account.subscriptionId).to.equal(undefined);
            expect(canceled.account.subscriptionStatus).to.equal('canceled');
        });

        it('ignores states older than the newest applied one', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('alice', { ...active, eventCreated: 100 });
            await store.applySubscription('alice', { status: 'canceled', subscriptionId: 'sub_1', eventCreated: 300 });
            const late = await store.applySubscription('alice', { ...active, eventCreated: 200 });
            expect(late.applied).to.equal(false);
            expect(late.account.planId).to.equal('free');
            expect(late.account.subscriptionId).to.equal(undefined);
        });

        it('does not let a non-entitled state of another subscription downgrade the current one', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('alice', { ...active, subscriptionId: 'sub_new', eventCreated: 100 });
            const old = await store.applySubscription('alice', { status: 'canceled', subscriptionId: 'sub_old', eventCreated: 200 });
            expect(old.applied).to.equal(false);
            expect(old.account.planId).to.equal('pro');
        });

        it('keeps Pro active when the superseded Starter subscription reports its end late', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('alice', { status: 'active', planId: 'starter', subscriptionId: 'sub_old', eventCreated: 100 });
            const switched = await store.applySubscription('alice', {
                status: 'active', planId: 'pro', subscriptionId: 'sub_new', eventCreated: 200, subscriptionStartedAt: 50,
            });
            expect(switched.account.planId).to.equal('pro');
            const lateCancel = await store.applySubscription('alice', {
                status: 'canceled', subscriptionId: 'sub_old', eventCreated: 300,
            });
            expect(lateCancel.applied).to.equal(false);
            const account = await store.getOrCreateAccount('alice');
            expect(account.planId).to.equal('pro');
            expect(account.subscriptionId).to.equal('sub_new');
            expect(account.subscriptionStatus).to.equal('active');
            expect((await store.getEntitlements('alice')).planId).to.equal('pro');
        });

        it('never switches to another subscription on a plain update, only to a newer purchase', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('alice', { ...active, subscriptionId: 'sub_current', planId: 'pro', eventCreated: 100 });
            const oldActive = await store.applySubscription('alice', { ...active, subscriptionId: 'sub_old', planId: 'pro', eventCreated: 200 });
            expect(oldActive.applied).to.equal(false);
            expect(oldActive.account.subscriptionId).to.equal('sub_current');
            const checkout = await store.applySubscription('alice', {
                ...active, subscriptionId: 'sub_new', planId: 'pro', eventCreated: 300, subscriptionStartedAt: 50,
            });
            expect(checkout.applied).to.equal(true);
            expect(checkout.account.planId).to.equal('pro');
            expect(checkout.account.subscriptionId).to.equal('sub_new');
            expect(checkout.account.provider).to.equal('whop');
        });

        it('finds the login of a subscription and remembers handled event ids', async () => {
            const store = makeStore(filePath);
            await store.applySubscription('Alice', { ...active, eventCreated: 100 });
            expect(await store.findLoginBySubscription('sub_1')).to.equal('alice');
            expect(await store.hasProcessedBillingEvent('evt_1')).to.equal(false);
            await store.markBillingEventProcessed('evt_1');
            expect(await store.hasProcessedBillingEvent('evt_1')).to.equal(true);
        });

        it('serves repeated reads from the short TTL cache without hitting SQLite and refreshes after expiry or writes', async () => {
            const store = makeStore(filePath);
            await store.setPlan('alice', 'pro');
            const internal = store as unknown as {
                readAccount(key: string): unknown;
                accountCache?: Map<string, { account: { planId: string; subscriptionsToEnd?: string[] }; cachedAt: number }>;
            };
            let sqliteReads = 0;
            const originalReadAccount = internal.readAccount.bind(store);
            internal.readAccount = (key: string) => {
                sqliteReads++;
                return originalReadAccount(key);
            };

            const results = await Promise.all(Array.from({ length: 20 }, () => store.hasCloudAccess('Alice')));
            expect(results).to.deep.equal(Array(20).fill(true));
            expect(await store.planToSign('alice')).to.equal('pro');
            expect(sqliteReads).to.equal(0);

            // Caller mutations never poison the cached entry.
            const returned = await store.getOrCreateAccount('alice');
            (returned as { planId: string }).planId = 'free';
            expect((await store.getOrCreateAccount('alice')).planId).to.equal('pro');

            // Local plan changes update the cache immediately.
            await store.setPlan('alice', 'free');
            expect(await store.hasCloudAccess('alice')).to.equal(false);

            // After TTL expiry, an external write from another process is picked up.
            const peer = makeStore(filePath);
            await peer.setPlan('alice', 'starter');
            const cached = internal.accountCache?.get('alice');
            expect(cached).to.not.equal(undefined);
            internal.accountCache?.set('alice', { account: cached!.account, cachedAt: 0 });
            expect(await store.hasCloudAccess('alice')).to.equal(true);
            expect(sqliteReads).to.be.greaterThan(0);
        });

        it('prunes expired billing event ids in one batch while retaining recent ones', async () => {
            const store = makeStore(filePath);
            const t0 = Date.parse('2026-10-01T00:00:00Z');
            const day = 24 * 60 * 60 * 1000;
            for (let i = 0; i < 10; i++) {
                await store.markBillingEventProcessed(`old_${i}`, new Date(t0));
            }
            await store.markBillingEventProcessed('recent_1', new Date(t0 + 25 * day));
            await store.markBillingEventProcessed('newest', new Date(t0 + 31 * day));
            expect(await store.hasProcessedBillingEvent('old_0')).to.equal(false);
            expect(await store.hasProcessedBillingEvent('old_9')).to.equal(false);
            expect(await store.hasProcessedBillingEvent('recent_1')).to.equal(true);
            expect(await store.hasProcessedBillingEvent('newest')).to.equal(true);
        });
    });
});
