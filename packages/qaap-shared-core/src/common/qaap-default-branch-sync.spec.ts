// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    effectiveDefaultBranchAutoSync,
    shouldOfferDefaultBranchSyncNotice,
    type QaapDefaultBranchSyncStatus,
} from './qaap-default-branch-sync';

const NOW = 1_000_000;

const status = (overrides: Partial<QaapDefaultBranchSyncStatus> = {}): QaapDefaultBranchSyncStatus =>
    ({ state: 'behind', defaultBranch: 'master', behind: 3, ahead: 0, preference: {}, autoSyncAll: false, ...overrides });

describe('default branch sync contract', () => {

    it('effective auto-sync is the project override, else the global switch, else on', () => {
        expect(effectiveDefaultBranchAutoSync({}, true)).to.equal(true);
        expect(effectiveDefaultBranchAutoSync({}, false)).to.equal(false);
        expect(effectiveDefaultBranchAutoSync({}, undefined)).to.equal(true);
        expect(effectiveDefaultBranchAutoSync({ autoSync: false }, true)).to.equal(false);
        expect(effectiveDefaultBranchAutoSync({ autoSync: true }, false)).to.equal(true);
    });

    it('offers the notice only when effective auto-sync is off and the project is undecided', () => {
        expect(shouldOfferDefaultBranchSyncNotice(status(), NOW)).to.equal(true);
        expect(shouldOfferDefaultBranchSyncNotice(status({ autoSyncAll: true }), NOW)).to.equal(false);
        expect(shouldOfferDefaultBranchSyncNotice(status({ preference: { autoSync: false } }), NOW)).to.equal(false);
        expect(shouldOfferDefaultBranchSyncNotice(status({ preference: { autoSync: true } }), NOW)).to.equal(false);
    });

    it('does not offer while snoozed, when up to date or without a status', () => {
        expect(shouldOfferDefaultBranchSyncNotice(status({ preference: { snoozedUntil: NOW + 1 } }), NOW)).to.equal(false);
        expect(shouldOfferDefaultBranchSyncNotice(status({ preference: { snoozedUntil: NOW - 1 } }), NOW)).to.equal(true);
        expect(shouldOfferDefaultBranchSyncNotice(status({ state: 'up-to-date', behind: 0 }), NOW)).to.equal(false);
        expect(shouldOfferDefaultBranchSyncNotice(undefined, NOW)).to.equal(false);
    });
});
