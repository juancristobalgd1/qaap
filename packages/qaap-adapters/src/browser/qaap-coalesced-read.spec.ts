// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_COALESCED_READ_STALE_MS, QaapCoalescedRead } from './qaap-coalesced-read';

describe('QaapCoalescedRead', () => {
    const realNow = Date.now;
    let version: number;
    let sent: { resolve(): void; reject(): void }[];
    let reads: QaapCoalescedRead<number>;

    /** Answers with the version of the data at the moment the request was sent. */
    const load = (): Promise<number> => {
        const seen = version;
        return new Promise<number>((resolve, reject) => sent.push({ resolve: () => resolve(seen), reject: () => reject(new Error('down')) }));
    };
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    beforeEach(() => {
        version = 1;
        sent = [];
        reads = new QaapCoalescedRead<number>();
    });

    afterEach(() => Date.now = realNow);

    it('sends one request for seven callers of the same moment', async () => {
        const answers = Array.from({ length: 7 }, () => reads.read('a', load));
        await flush();
        expect(sent).to.have.length(1);
        sent[0].resolve();
        expect(await Promise.all(answers)).to.deep.equal([1, 1, 1, 1, 1, 1, 1]);
    });

    it('asks once more for everyone who came while a request was in flight, so nobody gets older data', async () => {
        const first = reads.read('a', load);
        await flush();
        version = 2;
        const later = [reads.read('a', load), reads.read('a', load), reads.read('a', load)];
        await flush();
        expect(sent).to.have.length(1);
        sent[0].resolve();
        await flush();
        expect(sent).to.have.length(2);
        sent[1].resolve();
        expect(await first).to.equal(1);
        expect(await Promise.all(later)).to.deep.equal([2, 2, 2]);
    });

    it('keeps different keys apart', async () => {
        void reads.read('a', load);
        void reads.read('b', load);
        await flush();
        expect(sent).to.have.length(2);
    });

    it('hands a failure to its callers only and recovers', async () => {
        const first = reads.read('a', load).then(() => 'ok', () => 'failed');
        await flush();
        const second = reads.read('a', load);
        sent[0].reject();
        await flush();
        sent[1].resolve();
        expect(await first).to.equal('failed');
        expect(await second).to.equal(1);
        void reads.read('a', load);
        await flush();
        expect(sent).to.have.length(3);
    });

    it('does not wait for a request that hangs', async () => {
        void reads.read('a', load);
        await flush();
        const later = realNow() + QAAP_COALESCED_READ_STALE_MS + 1;
        Date.now = () => later;
        const answer = reads.read('a', load);
        await flush();
        expect(sent).to.have.length(2);
        sent[1].resolve();
        expect(await answer).to.equal(1);
    });
});
