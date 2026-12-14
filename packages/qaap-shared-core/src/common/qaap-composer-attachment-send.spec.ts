// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { AIVariableResolutionRequest, AIVariableService } from '@theia/ai-core';
import { applyComposerAttachmentsToPrompt } from './qaap-composer-attachment-prompt';
import {
    buildComposerAttachmentContextArg,
    composerAttachmentBodyRefs,
    composerAttachmentIdFromRequest,
    finalizeComposerContextEntry,
    type StickyComposerContextEntry,
} from './qaap-composer-context-entry';

const ID_A = '0123456789abcdef0123456789abcdef';
const ID_B = 'fedcba9876543210fedcba9876543210';
const IMAGE_VARIABLE = { id: 'imageContext', name: 'imageContext', description: '' } as AIVariableResolutionRequest['variable'];
const attachmentRequest = (id: string): AIVariableResolutionRequest => ({
    variable: IMAGE_VARIABLE,
    arg: buildComposerAttachmentContextArg(id),
});

describe('composer attachments on the send path', () => {
    it('the attachment arg round-trips to its id and ignores pending, empty and path args', () => {
        expect(composerAttachmentIdFromRequest(attachmentRequest(ID_A))).to.equal(ID_A);
        expect(composerAttachmentIdFromRequest({ variable: IMAGE_VARIABLE, arg: '__qaap_pending__:chip-1' })).to.equal(undefined);
        expect(composerAttachmentIdFromRequest({ variable: IMAGE_VARIABLE, arg: '__qaap_attachment__:' })).to.equal(undefined);
        expect(composerAttachmentIdFromRequest({ variable: IMAGE_VARIABLE, arg: 'file:///proj/a.png' })).to.equal(undefined);
        expect(composerAttachmentIdFromRequest(undefined)).to.equal(undefined);
    });

    it('composerAttachmentBodyRefs lists the ids in order without duplicates, and is undefined when there are none', () => {
        expect(composerAttachmentBodyRefs([
            attachmentRequest(ID_A),
            { variable: IMAGE_VARIABLE, arg: 'file:///proj/a.png' },
            attachmentRequest(ID_B),
            attachmentRequest(ID_A),
        ])).to.deep.equal([{ id: ID_A }, { id: ID_B }]);
        expect(composerAttachmentBodyRefs([{ variable: IMAGE_VARIABLE, arg: 'file:///proj/a.png' }])).to.equal(undefined);
        expect(composerAttachmentBodyRefs(undefined)).to.equal(undefined);
    });

    it('the preamble builder never resolves an attachment request, so the prompt text carries no attachment path', async () => {
        const resolved: string[] = [];
        const variableService = {
            resolveVariable: async (request: AIVariableResolutionRequest) => {
                resolved.push(request.arg ?? '');
                return undefined;
            },
        } as unknown as AIVariableService;

        const text = await applyComposerAttachmentsToPrompt(
            'Compare the two screenshots',
            [attachmentRequest(ID_A), attachmentRequest(ID_B)],
            variableService,
        );

        expect(text).to.equal('Compare the two screenshots');
        expect(resolved).to.deep.equal([]);
    });

    it('finalizing an upload keeps an image blob thumbnail and stores the ref on the chip', () => {
        const entry: StickyComposerContextEntry = {
            id: 'chip-1',
            request: { variable: IMAGE_VARIABLE, arg: '__qaap_pending__:chip-1' },
            localPreviewSrc: 'blob:keep-me',
            pending: true,
            displayName: 'screen.png',
        };
        const ref = { id: ID_A, name: 'screen.png', mimeType: 'image/png', size: 8 };

        finalizeComposerContextEntry(entry, attachmentRequest(ID_A), ref);

        expect(entry.pending).to.equal(false);
        expect(entry.attachment).to.deep.equal(ref);
        expect(entry.localPreviewSrc).to.equal('blob:keep-me');
        expect(composerAttachmentIdFromRequest(entry.request)).to.equal(ID_A);
    });

    it('finalizing a path-based request without an attachment clears the preview as before', () => {
        const entry: StickyComposerContextEntry = {
            id: 'chip-2',
            request: { variable: IMAGE_VARIABLE, arg: '__qaap_pending__:chip-2' },
            pending: true,
            displayName: 'legacy.png',
        };

        finalizeComposerContextEntry(entry, { variable: IMAGE_VARIABLE, arg: '.qaap-attachments/abc/legacy.png' });

        expect(entry.attachment).to.equal(undefined);
        expect(entry.localPreviewSrc).to.equal(undefined);
        expect(entry.pending).to.equal(false);
    });
});
