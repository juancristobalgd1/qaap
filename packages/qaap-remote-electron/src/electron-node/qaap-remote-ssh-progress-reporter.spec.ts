// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshProgress } from '../common/qaap-remote-ssh-progress';
import { QaapSshProgressReporter } from './qaap-remote-ssh-progress-reporter';

describe('qaap ssh progress reporter (throttle)', () => {

    let sent: QaapRemoteSshProgress[];
    let clock: number;
    let reporter: QaapSshProgressReporter;

    beforeEach(() => {
        sent = [];
        clock = 1_000;
        reporter = new QaapSshProgressReporter(update => sent.push(update), () => clock);
    });

    const TOTAL = 80 * 1024 * 1024;
    const bytes = (percent: number): number => Math.ceil(TOTAL * percent / 100);

    it('sends every change of stage at once', () => {
        reporter.step('connecting');
        reporter.step('identifying');
        reporter.step('packaging');
        expect(sent.map(update => update.step)).to.deep.equal(['connecting', 'identifying', 'packaging']);
        expect(sent.every(update => update.percent === undefined)).to.equal(true);
    });

    it('switches from packaging to uploading with the first byte, however soon it comes', () => {
        reporter.step('packaging');
        reporter.upload('uploading', 32_768, TOTAL);
        expect(sent[1]).to.deep.equal({ step: 'uploading', percent: 0, transferredBytes: 32_768, totalBytes: TOTAL });
    });

    it('sends at most four reports a second while an upload moves', () => {
        reporter.upload('uploading', bytes(0), TOTAL);
        for (let percent = 1; percent <= 60; percent++) {
            clock += 10; // 60 percent points in 600 ms
            reporter.upload('uploading', bytes(percent), TOTAL);
        }
        // t=0 plus one report per 250 ms inside the 600 ms.
        expect(sent.map(update => update.percent)).to.deep.equal([0, 25, 50]);
    });

    it('skips changes smaller than 1 % even when the interval has passed', () => {
        reporter.upload('uploading', bytes(10), TOTAL);
        clock += 1_000;
        reporter.upload('uploading', bytes(10) + 1_000, TOTAL);
        expect(sent).to.have.length(1);
        clock += 1_000;
        reporter.upload('uploading', bytes(11), TOTAL);
        expect(sent.map(update => update.percent)).to.deep.equal([10, 11]);
    });

    it('never holds back the final 100 %, and sends it once', () => {
        reporter.upload('uploading', bytes(99), TOTAL);
        clock += 5; // well inside the interval
        reporter.upload('uploading', TOTAL, TOTAL);
        reporter.upload('uploading', TOTAL, TOTAL);
        expect(sent.map(update => update.percent)).to.deep.equal([99, 100]);
        expect(sent[1]).to.include({ transferredBytes: TOTAL, totalBytes: TOTAL });
    });

    it('reports the Node.js upload as its own stage', () => {
        reporter.step('node');
        clock += 300;
        reporter.upload('node', 10, 100);
        expect(sent[sent.length - 1]).to.deep.equal({ step: 'node', percent: 10, transferredBytes: 10, totalBytes: 100 });
    });

    it('has no percentage for a file of unknown size, and reports only the stage', () => {
        reporter.upload('uploading', 1_000, 0);
        reporter.upload('uploading', 2_000, 0);
        expect(sent).to.deep.equal([{ step: 'uploading' }]);
    });
});
