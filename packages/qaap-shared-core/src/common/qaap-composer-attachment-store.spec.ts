// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_COMPOSER_ATTACHMENTS_GITIGNORE,
    composerAttachmentRelativePath,
    sanitizeComposerAttachmentFileName,
} from './qaap-composer-attachment-store';

describe('qaap-composer-attachment-store', () => {
    it('keeps every attachment under its own folder inside .qaap-attachments', () => {
        expect(composerAttachmentRelativePath('a1b2c3d4', 'screenshot.png')).to.equal('.qaap-attachments/a1b2c3d4/screenshot.png');
    });

    it('cannot escape the attachments folder through the file name or the id', () => {
        expect(composerAttachmentRelativePath('../../x', '../../etc/passwd')).to.equal('.qaap-attachments/x/passwd');
        expect(sanitizeComposerAttachmentFileName('..\\..\\secret.txt')).to.equal('secret.txt');
        expect(sanitizeComposerAttachmentFileName('..')).to.equal('attachment');
        expect(sanitizeComposerAttachmentFileName('a<b>:c?.txt')).to.equal('a-b-c-.txt');
        expect(sanitizeComposerAttachmentFileName('')).to.equal('attachment');
    });

    it('keeps the extension when it shortens a long name', () => {
        const long = `${'a'.repeat(200)}.png`;
        const sanitized = sanitizeComposerAttachmentFileName(long);
        expect(sanitized.length).to.equal(120);
        expect(sanitized.endsWith('.png')).to.equal(true);
        expect(sanitizeComposerAttachmentFileName('b'.repeat(200))).to.have.lengthOf(120);
    });

    it('ignores everything in the folder, the .gitignore included', () => {
        expect(QAAP_COMPOSER_ATTACHMENTS_GITIGNORE.split('\n')).to.include('*');
    });
});
