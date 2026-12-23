// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isBillingDevActivateEnabled, isWhopBillingConfigured, mapWhopMembership, resolveBillingPublicOrigin, safeWhopUrl, verifyWhopWebhook, whopApiBase, whopMembershipStatus } from './qaap-whop-billing';

describe('qaap-whop-billing', () => {

    const ENV = { WHOP_API_KEY: 'k', WHOP_ACCOUNT_ID: 'biz_1', WHOP_VARIANT_STARTER_MONTHLY: 'plan_s', WHOP_VARIANT_PRO_MONTHLY: 'plan_p' };

    it('stays in the sandbox unless production is asked for, and needs every value', () => {
        expect(whopApiBase({})).to.contain('sandbox-api.whop.com');
        expect(whopApiBase({ WHOP_ENV: 'production-test' })).to.contain('sandbox-api.whop.com');
        expect(whopApiBase({ WHOP_ENV: 'prod' })).to.equal('https://api.whop.com/api/v1');
        expect(isWhopBillingConfigured(ENV)).to.equal(true);
        for (const key of Object.keys(ENV)) {
            expect(isWhopBillingConfigured({ ...ENV, [key]: ' ' }), key).to.equal(false);
        }
    });

    it('verifies the example of Whop\'s own documentation', () => {
        const body = Buffer.from('{"id":"msg_bQPHmO2eBnHYtWWuxAN9K3Xd","type":"payment.succeeded","api_version":"v1"}');
        const headers = {
            'webhook-id': 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd', 'webhook-timestamp': '1786381404',
            'webhook-signature': 'v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=',
        };
        const secret = 'ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const now = 1786381404_000;
        expect(verifyWhopWebhook(body, headers, secret, now).type).to.equal('payment.succeeded');
        expect(verifyWhopWebhook(body, { ...headers, 'webhook-signature': `v1,AAAA ${headers['webhook-signature']}` }, secret, now).type).to.equal('payment.succeeded');
        expect(() => verifyWhopWebhook(body, headers, secret, now + 301_000)).to.throw('tolerance');
        expect(() => verifyWhopWebhook(body, headers, secret.slice(3), now)).to.throw('signature');
        expect(() => verifyWhopWebhook(body, { ...headers, 'webhook-signature': headers['webhook-signature'].slice(3) }, secret, now)).to.throw('signature');
    });

    it('maps the statuses, and an unknown one changes nothing', () => {
        expect(['active', 'trialing', 'past_due', 'unresolved', 'canceled', 'expired', 'completed', 'scheduled', 'new_status', undefined].map(whopMembershipStatus))
            .to.deep.equal(['active', 'active', 'past_due', 'past_due', 'canceled', 'canceled', 'canceled', 'pending', 'pending', 'pending']);
    });

    it('takes the plan from the price, and from the checkout only for a price replaced since', () => {
        const raw = { id: 'mem_1', status: 'active', created_at: '2026-12-01T00:00:00Z', metadata: { planId: 'pro', qaapLogin: 'ada' } };
        expect(mapWhopMembership({ ...raw, variant_id: 'plan_s' }, ENV).planId).to.equal('starter');
        expect(mapWhopMembership({ ...raw, variant_id: 'plan_before' }, ENV)).to.include({ planId: 'pro', login: 'ada', createdAt: Date.parse('2026-12-01T00:00:00Z') / 1000 });
        expect(mapWhopMembership({ ...raw, variant_id: 'plan_x', metadata: { planId: 'team' } }, ENV).planId).to.equal(undefined);
    });

    it('accepts only https pages of whop.com', () => {
        expect(['https://whop.com/a', 'https://sandbox.whop.com/a', 'http://whop.com/a', 'https://whop.com.evil.example/a', 'javascript:alert(1)', 7].map(url => !!safeWhopUrl(url)))
            .to.deep.equal([true, true, false, false, false, false]);
    });

    it('trusts only QAAP_PUBLIC_URL in a hosted runtime and never gives plans away there', () => {
        const hosted = { QAAP_CLOUD_MODE: 'docker', NODE_ENV: 'production' };
        expect(resolveBillingPublicOrigin('https://evil.example', undefined, hosted)).to.equal(undefined);
        expect(resolveBillingPublicOrigin('https://evil.example', undefined, { ...hosted, QAAP_PUBLIC_URL: 'https://qaaq.test/' })).to.equal('https://qaaq.test');
        expect(resolveBillingPublicOrigin('http://localhost:3000/', undefined, {})).to.equal('http://localhost:3000');
        expect(isBillingDevActivateEnabled(true, { ...hosted, QAAP_BILLING_DEV_CHECKOUT: '1' })).to.equal(false);
        expect(isBillingDevActivateEnabled(false, {})).to.equal(false);
        expect(isBillingDevActivateEnabled(true, {})).to.equal(true);
    });
});
