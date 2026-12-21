// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_COMPOSER_LONG_PASTE_THRESHOLD,
    createPastedTextFile,
    qaapPastedTextFileName,
    shouldConvertPastedTextToAttachment,
} from './qaap-composer-paste-attachment';

describe('qaap-composer-paste-attachment', () => {
    const over = 'a'.repeat(QAAP_COMPOSER_LONG_PASTE_THRESHOLD + 1);

    it('converts only text strictly over the threshold while enabled', () => {
        expect(shouldConvertPastedTextToAttachment(over, true)).to.equal(true);
        expect(shouldConvertPastedTextToAttachment('a'.repeat(QAAP_COMPOSER_LONG_PASTE_THRESHOLD), true)).to.equal(false);
        expect(shouldConvertPastedTextToAttachment('short', true)).to.equal(false);
    });

    it('never converts when disabled or without text', () => {
        expect(shouldConvertPastedTextToAttachment(over, false)).to.equal(false);
        expect(shouldConvertPastedTextToAttachment(undefined, true)).to.equal(false);
        expect(shouldConvertPastedTextToAttachment('', true)).to.equal(false);
    });

    it('names the file with a stable thousands separator', () => {
        expect(qaapPastedTextFileName(5001)).to.equal('Pasted text (5,001 chars).txt');
        expect(qaapPastedTextFileName(123456)).to.equal('Pasted text (123,456 chars).txt');
        expect(qaapPastedTextFileName(1234567)).to.equal('Pasted text (1,234,567 chars).txt');
    });

    it('creates a text/plain file with the pasted content', async () => {
        const file = createPastedTextFile(over);
        expect(file.name).to.equal('Pasted text (5,001 chars).txt');
        expect(file.type).to.equal('text/plain');
        expect(file.size).to.equal(over.length);
        expect(await file.text()).to.equal(over);
    });
});
