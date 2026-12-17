// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { buildAnnotateChatAttachArgs, formatPreviewFeedbackVerifySizeHint } from './qaap-preview-annotation-context';
import type { PreviewAnnotation } from './qaap-preview-annotation-types';

function annotation(partial: Partial<PreviewAnnotation> & Pick<PreviewAnnotation, 'id' | 'comment'>): PreviewAnnotation {
    return {
        workspaceId: 'ws',
        threadId: 't1',
        previewId: 'http://localhost:3001/',
        previewUrl: 'http://localhost:3001/',
        route: '/home',
        viewport: { mode: 'mobile', width: 390, height: 844 },
        anchor: { kind: 'page', documentXRatio: 0.2, documentYRatio: 0.3 },
        documentXRatio: 0.2,
        documentYRatio: 0.3,
        status: 'confirmed',
        createdAt: Date.now(),
        ...partial,
    };
}

describe('qaap-preview-annotation-context', () => {
    it('buildAnnotateChatAttachArgs returns undefined without confirmed annotations', () => {
        expect(buildAnnotateChatAttachArgs([], '/home', 'mobile')).to.equal(undefined);
    });

    it('buildAnnotateChatAttachArgs includes optional screenshot images for Send', () => {
        const confirmed = [
            annotation({ id: 'a1', comment: 'Move button' }),
            annotation({ id: 'a2', comment: 'Fix padding' }),
        ];
        const withoutImages = buildAnnotateChatAttachArgs(confirmed, '/home', 'mobile');
        expect(withoutImages?.submit).to.equal(true);
        expect(withoutImages?.images).to.equal(undefined);
        expect(withoutImages?.dedupeKey).to.contain('a1');
        expect(withoutImages?.contextBody).to.contain('Move button');

        const withImages = buildAnnotateChatAttachArgs(confirmed, '/home', 'mobile', [{
            name: 'preview-screenshot.png',
            mimeType: 'image/png',
            data: 'ZmFrZQ==',
        }]);
        expect(withImages?.images).to.have.length(1);
        expect(withImages?.images?.[0]?.name).to.equal('preview-screenshot.png');
    });

    it('formats multi-element annotations in agent context', () => {
        const confirmed = [
            annotation({
                id: 'a1',
                comment: 'Tweak layout',
                anchor: { kind: 'element', selector: 'iframe#preview', xRatio: 0.2, yRatio: 0.3 },
                element: { tagName: 'iframe', selector: 'iframe#preview', idHint: '3e3e3e3' },
                elements: [
                    { tagName: 'iframe', selector: 'iframe#preview', idHint: '3e3e3e3' },
                    { tagName: 'textarea', selector: 'textarea.note' },
                    { tagName: 'div', selector: 'div.card' },
                ],
            }),
        ];
        const args = buildAnnotateChatAttachArgs(confirmed, '/home', 'mobile');
        expect(args?.contextBody).to.contain('Elements (3):');
        expect(args?.contextBody).to.contain('<iframe> #3e3e3e3');
        expect(args?.contextBody).to.contain('<textarea>');
        expect(args?.contextBody).to.contain('<div>');
    });

    it('carries each annotation comment, its CSS selector and its element context into the attached body', () => {
        const confirmed = [
            annotation({
                id: 'a1',
                comment: 'quiero que no salga este boton',
                anchor: { kind: 'element', selector: 'button.primary', xRatio: 0.5, yRatio: 0.5 },
                element: { tagName: 'button', selector: 'button.primary', text: 'Probar vista 3D' },
            }),
        ];
        const args = buildAnnotateChatAttachArgs(confirmed, '/home', 'mobile');
        expect(args?.contextBody).to.contain('- Comment: quiero que no salga este boton');
        expect(args?.contextBody).to.contain('- Selector: button.primary');
        expect(args?.contextBody).to.contain('- Route: /home');
        expect(args?.contextBody).to.contain('Probar vista 3D');
    });

    it('tells the agent how to verify at the annotated size, right after the viewport line', () => {
        const confirmed = [annotation({ id: 'a1', comment: 'Fix overlap', viewport: { mode: 'desktop', width: 516, height: 601 } })];
        const lines = buildAnnotateChatAttachArgs(confirmed, '/home', 'desktop')!.contextBody.split('\n');
        const viewportIndex = lines.indexOf('- Viewport: desktop 516x601');
        expect(viewportIndex).to.be.greaterThan(-1);
        expect(lines[viewportIndex + 1]).to.equal('- Verify at this size: pass width=516 height=601 to the preview tools.');
    });

    it('keeps mobile emulation in the verify hint and clamps the size into the tool range', () => {
        expect(formatPreviewFeedbackVerifySizeHint({ mode: 'mobile', width: 390, height: 844 }))
            .to.equal('- Verify at this size: pass viewport=mobile width=390 height=844 to the preview tools.');
        expect(formatPreviewFeedbackVerifySizeHint({ mode: 'desktop', width: 120.6, height: 5000 }))
            .to.equal('- Verify at this size: pass width=240 height=2160 to the preview tools.');
        expect(formatPreviewFeedbackVerifySizeHint({ mode: 'desktop', width: 0, height: 600 })).to.equal(undefined);
    });
});
