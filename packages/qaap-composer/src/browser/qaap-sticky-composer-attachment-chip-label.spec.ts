// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { AIVariableResolutionRequest } from '@theia/ai-core';
import { IMAGE_CONTEXT_VARIABLE } from '@theia/ai-chat/lib/common/image-context-variable';
import {
    buildComposerAttachmentContextArg,
    type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { MobileProjectsStickyComposerContextUi } from './mobile-projects-sticky-composer-context-ui';
import {
    renderStickyComposerContextStrip,
    resolveStickyComposerContextChip,
} from './qaap-sticky-composer-context-ui';

const ID = '0123456789abcdef0123456789abcdef';

/** The request an uploaded image chip carries (`composerAttachmentRequest`): it only names the stored id. */
function composerAttachmentRequest(ref: QaapAgentAttachmentRef): AIVariableResolutionRequest {
    return { variable: IMAGE_CONTEXT_VARIABLE, arg: buildComposerAttachmentContextArg(ref.id) };
}

function uploadedImage(name: string): StickyComposerContextEntry {
    const attachment: QaapAgentAttachmentRef = { id: ID, name, mimeType: 'image/png', size: 1234 };
    return { id: 'chip-1', request: composerAttachmentRequest(attachment), attachment, localPreviewSrc: 'blob:local' };
}

/**
 * Staging, 360 px: an image uploaded from the device showed "imageContext" (the variable name) on its chip, because the
 * host's chip provider only sees the request, whose arg names the stored id. The chip is the attachment's file name.
 */
describe('composer attachment chip label', () => {
    let disableJSDOM: () => void;
    let contextUi: MobileProjectsStickyComposerContextUi;

    before(() => {
        // The context UI module touches the DOM when it loads.
        disableJSDOM = enableJSDOM();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { MobileProjectsStickyComposerContextUi: ContextUi } = require('./mobile-projects-sticky-composer-context-ui') as
            typeof import('./mobile-projects-sticky-composer-context-ui');
        // The production host: its provider formats chips from the request alone (mobile-projects-panel-factory).
        contextUi = new ContextUi({
            formatContextChip: (request: Parameters<typeof resolveStickyComposerContextChip>[0]) => resolveStickyComposerContextChip(request),
        } as never);
    });

    after(() => {
        disableJSDOM();
    });

    it('labels an uploaded image chip with its file name, not the variable name', () => {
        const view = contextUi.formatComposerContextEntry(uploadedImage('qaap-test-red-blue-yellow.png'));
        expect(view.title).to.equal('qaap-test-red-blue-yellow.png');
        expect(view.attachmentKind).to.equal('image');
        expect(view.previewSrc).to.equal('blob:local');
    });

    it('falls back to a localized "Image" when the attachment has no name or only its id is known', () => {
        expect(contextUi.formatComposerContextEntry(uploadedImage('  ')).title).to.equal('Image');
        const idOnly = resolveStickyComposerContextChip(composerAttachmentRequest({ id: ID, name: 'x.png', mimeType: 'image/png', size: 1 }));
        expect(idOnly.title).to.equal('Image');
        expect(idOnly.title).to.not.equal('imageContext');
    });

    it('uses the file name as the thumbnail alt text in the rendered strip', () => {
        {
            const items = [uploadedImage('qaap-test-red-blue-yellow.png')];
            const strip = renderStickyComposerContextStrip({
                items,
                formatChip: item => contextUi.formatComposerContextEntry(item),
                onRemoveItem: () => undefined,
                onClearAll: () => undefined,
            });
            document.body.append(strip);
            expect(strip.textContent).to.not.contain('imageContext');
            const thumb = strip.querySelector('img');
            expect(thumb?.getAttribute('alt')).to.equal('qaap-test-red-blue-yellow.png');
        }
    });
});
