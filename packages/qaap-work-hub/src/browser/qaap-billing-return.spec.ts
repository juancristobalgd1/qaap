// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import * as billingClient from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type { QaapBillingApiResponse } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { handleQaapBillingReturn } from './qaap-billing-return';
import { rememberQaapAccountBillingPlanId } from './qaap-workbench-account-menu';

describe('handleQaapBillingReturn', () => {
    afterEach(() => {
        sinon.restore();
        window.history.replaceState({}, '', '/');
        // A successful return caches the plan for the account menu label; forget it so later specs see no plan.
        rememberQaapAccountBillingPlanId(undefined);
    });

    it('loads the account menu lazily after confirming a checkout', async () => {
        const response = {
            entitlements: { planId: 'starter' },
        } as QaapBillingApiResponse;
        const confirmCheckout = sinon.stub(billingClient, 'confirmQaapBillingCheckout').resolves(response);
        window.history.replaceState({}, '', '/?qaapBilling=success&checkout=checkout-1&plan=starter');

        const result = await handleQaapBillingReturn();

        expect(confirmCheckout.calledOnceWithExactly('checkout-1')).to.equal(true);
        expect(result).to.deep.equal({ kind: 'success', openBilling: true, planId: 'starter' });
        expect(window.location.search).to.equal('');
    });
});
