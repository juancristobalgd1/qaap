// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { formatPullRequestDiffStat, hasPullRequestDiffStat } from './qaap-pull-request-diff-stat';

describe('qaap-pull-request-diff-stat', () => {

    it('formats real line counts', () => {
        expect(formatPullRequestDiffStat({ adds: 12, dels: 3 })).to.equal('+12 -3');
        expect(formatPullRequestDiffStat({ adds: 0, dels: 0, partial: false })).to.equal('+0 -0');
    });

    it('never renders undefined: missing counts (list endpoint) or partial search summaries give no stat', () => {
        expect(formatPullRequestDiffStat({})).to.equal(undefined);
        expect(formatPullRequestDiffStat({ adds: undefined, dels: 3 })).to.equal(undefined);
        expect(formatPullRequestDiffStat({ adds: Number.NaN, dels: 3 })).to.equal(undefined);
        expect(formatPullRequestDiffStat({ adds: 1, dels: 2, partial: true })).to.equal(undefined);
        expect(hasPullRequestDiffStat({ adds: 1, dels: 2 })).to.equal(true);
        expect(hasPullRequestDiffStat({ adds: 1 })).to.equal(false);
    });
});
