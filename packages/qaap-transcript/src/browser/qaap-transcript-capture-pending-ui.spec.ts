// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { parseHTML } from 'linkedom';
import {
    buildQaapVisualVerificationMarkdown,
    QAAP_VISUAL_VERIFICATION_MARKER,
} from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import {
    buildTranscriptCapturePendingChip,
    enhanceTranscriptCaptureDirectives,
    isTranscriptCaptureClosed,
    syncTranscriptCaptureClosedRow,
    TRANSCRIPT_CAPTURE_EXPIRY_MS,
    TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS,
    transcriptCaptureExpiresAt,
} from './qaap-transcript-capture-pending-ui';
import {
    enhanceTranscriptMarkdownRichContent,
    TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS,
} from './qaap-transcript-rich-content-ui';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('qaap-transcript-capture-pending-ui', () => {

    useSuiteJSDOM();

    const { document } = parseHTML('<!DOCTYPE html><html><body></body></html>');
    let previousDocument: Document | undefined;

    // Per test, not per suite: the root JSDOM hook re-creates `document` in its beforeEach when an earlier suite
    // disabled JSDOM, which would silently replace a document installed once in `before`.
    beforeEach(() => {
        previousDocument = globalThis.document;
        (globalThis as typeof globalThis & { document: Document }).document = document as unknown as Document;
    });

    afterEach(() => {
        if (previousDocument) {
            (globalThis as typeof globalThis & { document: Document }).document = previousDocument;
        }
    });

    function createMessageRow(contentHtml: string): { row: HTMLElement; host: HTMLElement } {
        const row = document.createElement('div');
        row.className = 'theia-mobile-agent-transcript-msg theia-mod-agent';
        const host = document.createElement('div');
        host.className = 'theia-mobile-agent-transcript-content theia-mod-markdown';
        host.innerHTML = contentHtml;
        row.append(host);
        document.body.append(row);
        return { row, host };
    }

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('builds image and video pending chips with route badges', () => {
        const imageChip = buildTranscriptCapturePendingChip('image', ['/']);
        expect(imageChip.classList.contains('theia-mod-image')).to.equal(true);
        expect(imageChip.querySelector('.theia-mobile-agent-transcript-capture-pending-routes')?.textContent).to.equal('/');

        const videoChip = buildTranscriptCapturePendingChip('video', ['/', '/checkout']);
        expect(videoChip.classList.contains('theia-mod-video')).to.equal(true);
        expect(videoChip.querySelector('.theia-mobile-agent-transcript-capture-pending-label')?.textContent)
            .to.contain('Processing video');
    });

    it('inserts a skeleton chip below a capture directive paragraph while evidence is pending', () => {
        const { host } = createMessageRow('<p>Listo.</p><p>[QAAP capture: /]</p>');
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(1);

        const chip = host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chip).to.not.equal(null);
        expect(chip?.classList.contains('theia-mod-image')).to.equal(true);
        expect(host.querySelector('p.theia-mobile-agent-transcript-capture-directive')?.textContent)
            .to.contain('[QAAP capture: /]');
        expect(host.querySelector('p.theia-mobile-agent-transcript-capture-directive')?.nextElementSibling)
            .to.equal(chip);
    });

    it('hides the raw [QAAP capture] token from the reader while keeping the pending chip', () => {
        const { host } = createMessageRow('<p>Capturo evidencia visual.</p><p>Aquí tienes las capturas:</p><p>[QAAP capture: /]</p>');
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(1);
        // A second pass over the same DOM must still find the directive and keep the chip.
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(1);

        const visible = host.cloneNode(true) as HTMLElement;
        visible.querySelectorAll('[hidden]').forEach(node => node.remove());
        expect(visible.textContent).to.not.contain('[QAAP');
        expect(visible.textContent).to.contain('Aquí tienes las capturas:');
        expect(host.querySelector('[hidden]')?.textContent).to.equal('[QAAP capture: /]');
        expect(host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.not.equal(null);
    });

    it('expires a settled capture after the deadline and never keeps the skeleton for good', () => {
        const settledAt = 1_000_000;
        const message = { id: 'a1', createdAt: settledAt - 5_000, runFinishedAt: settledAt } as unknown as Parameters<typeof isTranscriptCaptureClosed>[1];
        const expiresAt = settledAt + TRANSCRIPT_CAPTURE_EXPIRY_MS;
        expect(transcriptCaptureExpiresAt(message)).to.equal(expiresAt);
        expect(isTranscriptCaptureClosed(undefined, message, false, expiresAt - 1)).to.equal(false);
        expect(isTranscriptCaptureClosed(undefined, message, false, expiresAt)).to.equal(true);
        // A message still streaming never expires, however old its timestamps are.
        expect(isTranscriptCaptureClosed(undefined, message, true, expiresAt * 10)).to.equal(false);
        // Without a settle time the createdAt fallback applies.
        expect(transcriptCaptureExpiresAt({ createdAt: settledAt } as unknown as Parameters<typeof transcriptCaptureExpiresAt>[0]))
            .to.equal(settledAt + TRANSCRIPT_CAPTURE_EXPIRY_MS);
    });

    it('says the screenshot comes after the reply while it streams, with no deadline, then waits for it', () => {
        const { row, host } = createMessageRow('<p>Levanto la app.</p><p>[QAAP capture: /]</p>');
        syncTranscriptCaptureClosedRow(row, false, Date.now() - 1, true);
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(1);
        const chip = host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chip?.classList.contains('theia-mod-awaiting'), 'no empty image box mid-reply').to.equal(true);
        expect(chip?.classList.contains('theia-mod-unavailable'), 'a streaming reply never expires').to.equal(false);
        expect(chip?.querySelector('.theia-mobile-agent-transcript-capture-pending-label')?.textContent)
            .to.equal('Screenshot after the reply…');

        syncTranscriptCaptureClosedRow(row, false, Date.now() + 60_000, false);
        enhanceTranscriptCaptureDirectives(host);
        expect(chip?.classList.contains('theia-mod-awaiting')).to.equal(false);
        expect(chip?.querySelector('.theia-mobile-agent-transcript-capture-pending-label')?.textContent)
            .to.equal('Processing screenshot…');
    });

    it('renders a row whose deadline has passed as "Screenshot not available", not as a skeleton', () => {
        const { row, host } = createMessageRow('<p>Listo.</p><p>[QAAP capture: /]</p>');
        syncTranscriptCaptureClosedRow(row, false, Date.now() - 1);
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(1);

        const chip = host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chip?.classList.contains('theia-mod-unavailable')).to.equal(true);
        expect(chip?.querySelector('.theia-mobile-agent-transcript-capture-pending-label')?.textContent)
            .to.equal('Screenshot not available');
    });

    it('shows "not available" instead of a skeleton when the row can no longer receive a capture', () => {
        const { row, host } = createMessageRow('<p>Listo.</p><p>[QAAP capture]</p>');
        syncTranscriptCaptureClosedRow(row, true);
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(1);

        const chip = host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chip?.classList.contains('theia-mod-unavailable')).to.equal(true);
        expect(chip?.querySelector('.theia-mobile-agent-transcript-capture-pending-label')?.textContent)
            .to.equal('Screenshot not available');
    });

    it('flips an existing pending chip to "not available" once the row closes', () => {
        const { row, host } = createMessageRow('<p>[QAAP capture]</p>');
        enhanceTranscriptCaptureDirectives(host);
        syncTranscriptCaptureClosedRow(row, true);
        enhanceTranscriptCaptureDirectives(host);

        const chips = host.querySelectorAll(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chips.length).to.equal(1);
        expect(chips[0].classList.contains('theia-mod-unavailable')).to.equal(true);
    });

    it('closes the capture for failed or superseded turns only', () => {
        const conv = {
            messages: [
                { id: 'a1', role: 'agent' as const },
                { id: 'u2', role: 'user' as const },
                { id: 'a2', role: 'agent' as const },
            ],
        } as unknown as Parameters<typeof isTranscriptCaptureClosed>[0];
        expect(isTranscriptCaptureClosed(conv, { id: 'a2' }, false)).to.equal(false);
        expect(isTranscriptCaptureClosed(conv, { id: 'a2', error: 'sign in' }, false)).to.equal(true);
        expect(isTranscriptCaptureClosed(conv, { id: 'a1' }, false)).to.equal(true);
        expect(isTranscriptCaptureClosed(conv, { id: 'a2', error: 'sign in' }, true)).to.equal(false);
    });

    it('uses the video variant for `[QAAP record]` directives', () => {
        const { host } = createMessageRow('<p>[QAAP record: / /checkout]</p>');
        enhanceTranscriptCaptureDirectives(host);
        const chip = host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chip?.classList.contains('theia-mod-video')).to.equal(true);
        expect(chip?.querySelector('.theia-mobile-agent-transcript-capture-pending-routes')?.textContent)
            .to.equal('/ /checkout');
    });

    it('removes pending chips once visual verification evidence arrives in the message row', () => {
        const { row, host } = createMessageRow('<p>[QAAP capture: /]</p>');
        enhanceTranscriptCaptureDirectives(host);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.not.equal(null);

        const evidenceHost = document.createElement('div');
        evidenceHost.className = 'theia-mobile-agent-transcript-content theia-mod-markdown';
        evidenceHost.innerHTML = buildQaapVisualVerificationMarkdown('/qaap/api/agent-conversations/c1/visual-verifications/evidence-1', {
            status: 'passed',
            summary: 'Looks good.',
            issues: [],
        }).replace(/\n/g, '<br>');
        row.append(evidenceHost);

        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(0);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.equal(null);
        expect(evidenceHost.textContent).to.contain(QAAP_VISUAL_VERIFICATION_MARKER);
    });

    it('drops the skeleton once the message carries a failure note with no media and no visible marker', () => {
        const { row, host } = createMessageRow('<p>[QAAP capture: /]</p><p>Visual verification · Screenshot unavailable</p>');
        syncTranscriptCaptureClosedRow(row, false, Date.now() + TRANSCRIPT_CAPTURE_EXPIRY_MS, false);
        enhanceTranscriptCaptureDirectives(host);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.not.equal(null);

        // The renderer knows from the message that its evidence block arrived (here a failure note).
        syncTranscriptCaptureClosedRow(row, false, Date.now() + TRANSCRIPT_CAPTURE_EXPIRY_MS, false, true);
        expect(enhanceTranscriptCaptureDirectives(host)).to.equal(0);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.equal(null);
    });

    it('removes the skeleton for resolved image or video media in any row child', () => {
        const { row, host } = createMessageRow('<p>[QAAP record: /]</p>');
        enhanceTranscriptCaptureDirectives(host);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.not.equal(null);

        const mediaHost = document.createElement('div');
        const image = document.createElement('img');
        image.src = '/qaap/api/agent-conversations/c1/visual-verifications/image-1';
        const video = document.createElement('video');
        video.className = 'qaap-transcript-video-evidence';
        mediaHost.append(image, video);
        row.append(mediaHost);

        expect(enhanceTranscriptCaptureDirectives(mediaHost)).to.equal(0);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.equal(null);
    });

    it('reconciles a detached row after its evidence block is assembled', () => {
        const row = document.createElement('div');
        row.className = 'theia-mobile-agent-transcript-msg theia-mod-agent';
        const directiveHost = document.createElement('div');
        directiveHost.className = 'theia-mobile-agent-transcript-content theia-mod-markdown';
        directiveHost.innerHTML = '<p>[QAAP capture: /]</p>';

        // Simulate synchronous fallback rendering while the content host is detached.
        expect(enhanceTranscriptCaptureDirectives(directiveHost)).to.equal(1);

        const evidenceHost = document.createElement('div');
        evidenceHost.className = 'theia-mobile-agent-transcript-content theia-mod-markdown';
        const image = document.createElement('img');
        image.src = '/qaap/api/agent-conversations/c1/visual-verifications/image-2';
        evidenceHost.append(image);
        row.append(directiveHost, evidenceHost);

        // This is the row-builder reconciliation after all detached blocks are mounted.
        expect(enhanceTranscriptCaptureDirectives(directiveHost)).to.equal(0);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.equal(null);
    });

    it('hooks into markdown rich-content enhancement for rendered closing narrative', () => {
        const { row, host } = createMessageRow('<p>Done.</p><p>[QAAP capture: /]</p>');
        enhanceTranscriptMarkdownRichContent(host);
        expect(row.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.not.equal(null);
    });

    it('wraps rendered Markdown tables in a bounded horizontal scroller', () => {
        const { host } = createMessageRow('<table><thead><tr><th>File</th></tr></thead><tbody><tr><td>index.ts</td></tr></tbody></table>');

        enhanceTranscriptMarkdownRichContent(host);

        const scroll = host.querySelector(`.${TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS}`);
        expect(scroll?.querySelector('table')).to.not.equal(null);
        expect(host.querySelectorAll(`.${TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS}`).length).to.equal(1);

        enhanceTranscriptMarkdownRichContent(host);
        expect(host.querySelectorAll(`.${TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS}`).length).to.equal(1);
    });
});
