// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { qaapHostKeyHostLabel, qaapIsHostKeyAnswer, qaapTrustsHostKey } from './qaap-remote-ssh-prompts';

describe('host-key answers', () => {
    const fingerprint = 'SHA256:abcDEF123+/xyz';

    it('trusts only "yes" (any case, trimmed) or the fingerprint with or without its SHA256: prefix', () => {
        for (const answer of ['yes', 'YES', ' Yes ', fingerprint, 'abcDEF123+/xyz']) {
            expect(qaapTrustsHostKey(answer, fingerprint), answer).to.equal(true);
        }
    });

    it('does not trust anything else: no default, no "y", no near-miss of the fingerprint', () => {
        for (const answer of [undefined, '', '   ', 'no', 'y', 'ok', 'yes please', 'true', 'SHA256:nope', 'abcDEF123+/xy', fingerprint.toLowerCase()]) {
            expect(qaapTrustsHostKey(answer, fingerprint), String(answer)).to.equal(false);
        }
    });

    it('understands yes, no and the fingerprint as answers, and nothing else', () => {
        for (const answer of ['yes', ' NO ', fingerprint, 'abcDEF123+/xyz']) {
            expect(qaapIsHostKeyAnswer(answer, fingerprint), answer).to.equal(true);
        }
        for (const answer of ['', 'maybe', 'y']) {
            expect(qaapIsHostKeyAnswer(answer, fingerprint), answer).to.equal(false);
        }
    });

    it('labels the host with its port unless it is the default', () => {
        expect(qaapHostKeyHostLabel('example.com', 22)).to.equal('example.com');
        expect(qaapHostKeyHostLabel('example.com', 2222)).to.equal('example.com:2222');
    });
});
