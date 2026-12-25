// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { stripAnsiEscapes, tailCiLog } from './qaap-ci-log-tail';

describe('qaap-ci-log-tail', () => {

    describe('stripAnsiEscapes', () => {
        it('removes colour codes and hyperlinks, and keeps the plain text', () => {
            expect(stripAnsiEscapes('\u001b[31mERROR\u001b[0m: build failed')).to.equal('ERROR: build failed');
            expect(stripAnsiEscapes('\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007')).to.equal('link');
        });
    });

    describe('tailCiLog', () => {
        it('keeps the last lines and says lines were dropped', () => {
            const raw = Array.from({ length: 5 }, (_, index) => `line ${index + 1}`).join('\n');
            expect(tailCiLog(raw, { maxLines: 2 })).to.deep.equal({ text: 'line 4\nline 5', lineCount: 2, truncated: true });
        });

        it('reports no truncation when the whole log fits, ignoring trailing blank lines', () => {
            expect(tailCiLog('a\nb\n\n', { maxLines: 10 })).to.deep.equal({ text: 'a\nb', lineCount: 2, truncated: false });
        });

        it('strips terminal colours and normalises Windows line ends before counting', () => {
            const log = tailCiLog('\u001b[32mok\u001b[0m\r\n\u001b[31mfail\u001b[0m\r\n');
            expect(log).to.deep.equal({ text: 'ok\nfail', lineCount: 2, truncated: false });
        });

        it('drops the partial first line of a byte-limited download', () => {
            expect(tailCiLog('cut mid-li\nwhole line\nlast', { droppedBefore: true })).to.deep.equal({
                text: 'whole line\nlast', lineCount: 2, truncated: true,
            });
        });

        it('caps the characters at a line boundary, so no line is cut in half', () => {
            const raw = ['first line here', 'second line', 'third'].join('\n');
            const capped = tailCiLog(raw, { maxChars: 20 });
            expect(capped.truncated).to.equal(true);
            // The last 20 characters start inside "first line here"; the cut moves to the next line break.
            expect(capped.text).to.equal('second line\nthird');
            expect(capped.text.length).to.be.at.most(20);
        });

        it('answers an empty log as empty and not truncated', () => {
            expect(tailCiLog('')).to.deep.equal({ text: '', lineCount: 0, truncated: false });
        });
    });
});
