// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import {
    enhanceTranscriptVideoLinks,
    handleTranscriptImageClick,
    openQaapImageLightbox,
    QaapTranscriptImageLightboxContribution,
} from './qaap-transcript-image-lightbox';

describe('qaap-transcript-image-lightbox', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM();
    });

    it('opens a full-page dialog with the image and closes via the close button', () => {
        const overlay = openQaapImageLightbox(document, 'https://example.test/evidence.png', 'QAAP preview evidence /');
        expect(document.querySelector('.qaap-transcript-image-lightbox')).to.equal(overlay);
        expect(overlay.getAttribute('role')).to.equal('dialog');
        expect(overlay.querySelector('img')?.src).to.equal('https://example.test/evidence.png');

        overlay.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(document.querySelector('.qaap-transcript-image-lightbox')).to.equal(null);
    });

    it('closes on Escape and on backdrop click, and replaces a previous lightbox', () => {
        openQaapImageLightbox(document, 'https://example.test/a.png', 'a');
        const second = openQaapImageLightbox(document, 'https://example.test/b.png', 'b');
        expect(document.querySelectorAll('.qaap-transcript-image-lightbox')).to.have.length(1);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(document.querySelector('.qaap-transcript-image-lightbox')).to.equal(null);

        const third = openQaapImageLightbox(document, 'https://example.test/c.png', 'c');
        third.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(document.querySelector('.qaap-transcript-image-lightbox')).to.equal(null);
        expect(second.isConnected).to.equal(false);
    });

    it('swaps webm evidence links for inline players, leaving other links alone', () => {
        document.body.innerHTML = `
            <div class="theia-mobile-agent-transcript-content">
                <p><a href="/qaap/api/agent-conversations/c1/visual-verifications/11111111-2222-3333-4444-555555555555.webm">QAAP preview video</a></p>
                <p><a id="doc" href="https://example.test/readme.md">docs</a></p>
            </div>`;
        expect(enhanceTranscriptVideoLinks(document, document)).to.equal(1);
        const video = document.querySelector<HTMLVideoElement>('video.qaap-transcript-video-evidence');
        expect(video).to.not.equal(null);
        expect(video!.getAttribute('src')).to.contain('.webm');
        expect(video!.controls).to.equal(true);
        expect(document.querySelector('#doc')).to.not.equal(null);
        expect(enhanceTranscriptVideoLinks(document, document)).to.equal(0);
    });

    it('delegates only clicks on images inside transcript content', () => {
        document.body.innerHTML = `
            <div class="theia-mobile-agent-transcript-content"><p><img src="https://example.test/x.png" alt="evidence"></p></div>
            <img id="outside" src="https://example.test/outside.png">`;
        const inside = document.querySelector<HTMLImageElement>('.theia-mobile-agent-transcript-content img')!;
        const outside = document.querySelector<HTMLImageElement>('#outside')!;

        const insideEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
        Object.defineProperty(insideEvent, 'target', { value: inside });
        expect(handleTranscriptImageClick(document, insideEvent)).to.equal(true);
        expect(document.querySelector('.qaap-transcript-image-lightbox')).to.not.equal(null);
        document.querySelector('.qaap-transcript-image-lightbox')!.remove();

        const outsideEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
        Object.defineProperty(outsideEvent, 'target', { value: outside });
        expect(handleTranscriptImageClick(document, outsideEvent)).to.equal(false);
        expect(document.querySelector('.qaap-transcript-image-lightbox')).to.equal(null);
    });

    it('observer skips streaming code-line mutations and still enhances newly added video links', async () => {
        const created: MutationObserver[] = [];
        const OrigMO = global.MutationObserver;
        global.MutationObserver = class extends OrigMO {
            constructor(cb: MutationCallback) {
                super(cb);
                created.push(this);
            }
        };
        const contribution = new QaapTranscriptImageLightboxContribution();
        contribution.onStart();
        global.MutationObserver = OrigMO;

        let qsaCalls = 0;
        const origQSA = Element.prototype.querySelectorAll;
        Element.prototype.querySelectorAll = function (sel: string): NodeListOf<Element> {
            qsaCalls++;
            return origQSA.call(this, sel);
        };

        try {
            const content = document.createElement('div');
            content.className = 'theia-mobile-agent-transcript-content';
            document.body.append(content);

            for (let i = 0; i < 50; i++) {
                const line = document.createElement('div');
                line.className = 'qaap-code-line';
                const sp = document.createElement('span');
                sp.textContent = `const x = ${i};`;
                line.append(sp);
                content.append(line);
            }
            await Promise.resolve();
            expect(qsaCalls).to.equal(0);

            const p = document.createElement('p');
            const a = document.createElement('a');
            a.setAttribute('href', '/qaap/api/agent-conversations/c1/visual-verifications/abc.webm');
            a.textContent = 'video';
            p.append(a);
            content.append(p);
            await Promise.resolve();
            expect(content.querySelector('video.qaap-transcript-video-evidence')).to.not.equal(null);
        } finally {
            Element.prototype.querySelectorAll = origQSA;
            created.forEach(o => o.disconnect());
        }
    });
});
