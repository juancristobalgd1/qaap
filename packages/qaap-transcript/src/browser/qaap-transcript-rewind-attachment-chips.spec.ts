// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { IMAGE_CONTEXT_VARIABLE } from '@theia/ai-chat/lib/common/image-context-variable';
import { FILE_VARIABLE } from '@theia/ai-core/lib/browser/file-variable-contribution';
import type { QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { rewindAttachmentContextEntries } from './qaap-transcript-rewind-attachment-chips';

const IMAGE_ID = '0123456789abcdef0123456789abcdef';
const FILE_ID = 'fedcba9876543210fedcba9876543210';

describe('rewindAttachmentContextEntries', () => {
    it('returns an empty list for no attachments', () => {
        expect(rewindAttachmentContextEntries([])).to.deep.equal([]);
    });

    it('maps each ref to one entry that keeps the ref, in order, with an image or file request', () => {
        const refs: QaapAgentAttachmentRef[] = [
            { id: IMAGE_ID, name: 'shot.png', mimeType: 'image/png', size: 10 },
            { id: FILE_ID, name: 'report.pdf', mimeType: 'application/pdf', size: 20 },
        ];

        const entries = rewindAttachmentContextEntries(refs);

        expect(entries).to.have.length(2);
        expect(entries[0].attachment).to.deep.equal(refs[0]);
        expect(entries[0].request.variable).to.equal(IMAGE_CONTEXT_VARIABLE);
        expect(entries[0].request.arg).to.equal(`__qaap_attachment__:${IMAGE_ID}`);
        expect(entries[1].attachment).to.deep.equal(refs[1]);
        expect(entries[1].request.variable).to.equal(FILE_VARIABLE);
        expect(entries[1].request.arg).to.equal(`__qaap_attachment__:${FILE_ID}`);
    });

    it('gives every entry a fresh id', () => {
        const refs: QaapAgentAttachmentRef[] = [
            { id: IMAGE_ID, name: 'a.png', mimeType: 'image/png', size: 1 },
            { id: FILE_ID, name: 'b.txt', mimeType: 'text/plain', size: 1 },
        ];

        const [first, second] = rewindAttachmentContextEntries(refs);

        expect(first.id).to.not.equal(second.id);
    });
});
