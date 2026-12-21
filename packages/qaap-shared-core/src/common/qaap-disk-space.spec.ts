// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapDiskSpace } from './qaap-disk-space';

const GB = 1_000_000_000;

describe('QaapDiskSpace', () => {

    it('is fine at 10 GB and above', () => {
        expect(QaapDiskSpace.evaluate(10 * GB)).to.equal('ok');
        expect(QaapDiskSpace.evaluate(500 * GB)).to.equal('ok');
    });

    it('warns below 10 GB and errors below 3 GB', () => {
        expect(QaapDiskSpace.evaluate(10 * GB - 1)).to.equal('warning');
        expect(QaapDiskSpace.evaluate(3 * GB)).to.equal('warning');
        expect(QaapDiskSpace.evaluate(3 * GB - 1)).to.equal('error');
        expect(QaapDiskSpace.evaluate(0)).to.equal('error');
    });

    it('says nothing about a reading it cannot trust', () => {
        expect(QaapDiskSpace.evaluate(Number.NaN)).to.equal('ok');
        expect(QaapDiskSpace.evaluate(-1)).to.equal('ok');
    });

    it('formats gigabytes with two decimals', () => {
        expect(QaapDiskSpace.formatGigabytes(2_345_000_000)).to.equal('2.35 GB');
        expect(QaapDiskSpace.formatGigabytes(0)).to.equal('0.00 GB');
        expect(QaapDiskSpace.formatGigabytes(9_999_000_000)).to.equal('10.00 GB');
    });

    it('parses the endpoint answer', () => {
        expect(QaapDiskSpace.parseStatus({ freeBytes: 5, totalBytes: 10, hostName: ' Mac ' })).to.deep.equal({ freeBytes: 5, totalBytes: 10, hostName: 'Mac' });
        expect(QaapDiskSpace.parseStatus({ freeBytes: 5 })).to.deep.equal({ freeBytes: 5, totalBytes: 0 });
        expect(QaapDiskSpace.parseStatus({ freeBytes: 'x' })).to.equal(undefined);
        expect(QaapDiskSpace.parseStatus({ freeBytes: -1 })).to.equal(undefined);
        expect(QaapDiskSpace.parseStatus(undefined)).to.equal(undefined);
    });
});
