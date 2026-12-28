// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { canWrite, remainingBytes } from './qaap-disk-quota';

describe('qaap-disk-quota', () => {

    it('never reports negative space', () => {
        expect(remainingBytes({ limitBytes: 10, usedBytes: 30 })).to.equal(0);
    });

    it('allows a write that exactly fills the quota', () => {
        expect(canWrite({ limitBytes: 100, usedBytes: 60 }, 40)).to.equal(true);
    });

    it('rejects a write over the quota', () => {
        expect(canWrite({ limitBytes: 100, usedBytes: 60 }, 41)).to.equal(false);
    });
});
