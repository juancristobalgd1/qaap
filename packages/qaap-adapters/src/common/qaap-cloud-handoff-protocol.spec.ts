// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapCloudHandoffEnabled,
    normalizeQaapHandoffUserCode,
    resolveQaapCloudUrl,
    sanitizeQaapHandoffDeviceName,
    sanitizeQaapOAuthReturnTo,
} from './qaap-cloud-handoff-protocol';

describe('qaap-cloud-handoff-protocol', () => {

    it('reads the feature flag', () => {
        expect(isQaapCloudHandoffEnabled({})).to.equal(false);
        expect(isQaapCloudHandoffEnabled({ QAAP_CLOUD_HANDOFF: '0' })).to.equal(false);
        expect(isQaapCloudHandoffEnabled({ QAAP_CLOUD_HANDOFF: '1' })).to.equal(true);
        expect(isQaapCloudHandoffEnabled({ QAAP_CLOUD_HANDOFF: ' true ' })).to.equal(true);
    });

    it('normalizes user codes and rejects anything outside the alphabet', () => {
        expect(normalizeQaapHandoffUserCode('bcdfghjk')).to.equal('BCDF-GHJK');
        expect(normalizeQaapHandoffUserCode(' BCDF GHJK ')).to.equal('BCDF-GHJK');
        expect(normalizeQaapHandoffUserCode('BCDF-GHJK')).to.equal('BCDF-GHJK');
        expect(normalizeQaapHandoffUserCode('ABCD-EFGH')).to.equal(undefined);
        expect(normalizeQaapHandoffUserCode('BCDF-GHJ0')).to.equal(undefined);
        expect(normalizeQaapHandoffUserCode('BCDF-GHJKL')).to.equal(undefined);
        expect(normalizeQaapHandoffUserCode(42)).to.equal(undefined);
    });

    it('sanitizes device names', () => {
        expect(sanitizeQaapHandoffDeviceName('  Mac\u0000Book\u202e Pro  ')).to.equal('Mac Book Pro');
        expect(sanitizeQaapHandoffDeviceName('x'.repeat(100))).to.have.length(64);
        expect(sanitizeQaapHandoffDeviceName(undefined)).to.equal('Qaap desktop');
        expect(sanitizeQaapHandoffDeviceName('   ')).to.equal('Qaap desktop');
    });

    it('only lets a sign-in return to the link page', () => {
        expect(sanitizeQaapOAuthReturnTo('/qaap/handoff/link')).to.equal('/qaap/handoff/link');
        expect(sanitizeQaapOAuthReturnTo('/qaap/handoff/link?code=bcdf-ghjk')).to.equal('/qaap/handoff/link?code=BCDF-GHJK');
        expect(sanitizeQaapOAuthReturnTo('https://evil.test/qaap/handoff/link')).to.equal(undefined);
        expect(sanitizeQaapOAuthReturnTo('//evil.test/qaap/handoff/link')).to.equal(undefined);
        expect(sanitizeQaapOAuthReturnTo('/qaap/handoff/link?code=BCDF-GHJK&next=//evil')).to.equal(undefined);
        expect(sanitizeQaapOAuthReturnTo('/')).to.equal(undefined);
        expect(sanitizeQaapOAuthReturnTo(undefined)).to.equal(undefined);
    });

    it('resolves the cloud URL: https origins, loopback http, otherwise qaaq.dev', () => {
        expect(resolveQaapCloudUrl({})).to.equal('https://qaaq.dev');
        expect(resolveQaapCloudUrl({ QAAP_CLOUD_URL: 'https://staging.qaaq.dev/' })).to.equal('https://staging.qaaq.dev');
        expect(resolveQaapCloudUrl({ QAAP_CLOUD_URL: 'http://localhost:3000' })).to.equal('http://localhost:3000');
        expect(resolveQaapCloudUrl({ QAAP_CLOUD_URL: 'http://example.com' })).to.equal('https://qaaq.dev');
        expect(resolveQaapCloudUrl({ QAAP_CLOUD_URL: 'https://user:pw@example.com' })).to.equal('https://qaaq.dev');
        expect(resolveQaapCloudUrl({ QAAP_CLOUD_URL: 'not a url' })).to.equal('https://qaaq.dev');
    });
});
