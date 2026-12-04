// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';

describe('QaapRemoteSshAddressClassifier', () => {
    const classifier = new QaapRemoteSshAddressClassifier();

    it('classifies names and empty input as not-an-ip', () => {
        for (const text of ['', '  ', 'example.com', 'a.b.c.d', 'localhost', 'v1.2.3.example']) {
            expect(classifier.classify(text).kind, text).to.equal('not-an-ip');
        }
    });

    it('returns the canonical address of public IPv4 and IPv6 literals', () => {
        expect(classifier.classify(' 8.8.8.8 ')).to.deep.equal({ kind: 'public', family: 4, address: '8.8.8.8' });
        expect(classifier.classify('[2606:4700:4700:0:0:0:0:1111]')).to.deep.equal({ kind: 'public', family: 6, address: '2606:4700:4700::1111' });
        expect(classifier.classify('2001:4860:4860:0000:0000:0000:0000:8888')).to.deep.equal({ kind: 'public', family: 6, address: '2001:4860:4860::8888' });
        // A single zero group is not compressed (RFC 5952).
        expect(classifier.classify('2606:4700:0:1:1:1:1:1')).to.deep.include({ kind: 'public', address: '2606:4700:0:1:1:1:1:1' });
    });

    it('names the reason a valid address is blocked', () => {
        const reason = (text: string): string => {
            const verdict = classifier.classify(text);
            return verdict.kind === 'blocked' ? verdict.reason : `not blocked: ${verdict.kind}`;
        };
        expect(reason('169.254.169.254')).to.contain('metadata');
        expect(reason('100.64.0.1')).to.contain('carrier-grade');
        expect(reason('10.0.0.1')).to.contain('private');
        expect(reason('::1')).to.contain('loopback');
        expect(reason('fd00::1')).to.contain('unique local');
        expect(reason('::ffff:8.8.8.8')).to.contain('IPv4-mapped');
    });

    it('treats every non-canonical spelling as malformed instead of normalizing it', () => {
        for (const text of ['2130706433', '0x7f.0.0.1', '0177.0.0.1', '127.1', '1.2.3', '01.2.3.4', '1.2.3.256', '::1%lo', 'fe80::1%eth0', ':::', '1::2::3', '12345::1', 'g::1']) {
            expect(classifier.classify(text).kind, text).to.equal('malformed');
        }
    });
});
