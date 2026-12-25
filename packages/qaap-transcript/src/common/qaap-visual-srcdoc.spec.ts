// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildQaapVisualSrcdoc,
    isQaapVisualResultOk,
    parseQaapTranscriptVisualInput,
    QAAP_VISUAL_CSP,
    QAAP_VISUAL_HEIGHT_MESSAGE,
    QAAP_VISUAL_IFRAME_SANDBOX,
    readQaapVisualHeightMessage,
} from './qaap-visual-srcdoc';

describe('qaap-visual-srcdoc', () => {

    it('sandboxes the iframe with scripts only', () => {
        expect(QAAP_VISUAL_IFRAME_SANDBOX).to.equal('allow-scripts');
        for (const forbidden of ['allow-same-origin', 'allow-top-navigation', 'allow-popups', 'allow-forms']) {
            expect(QAAP_VISUAL_IFRAME_SANDBOX).to.not.include(forbidden);
        }
    });

    it('puts the CSP meta, the color scheme and the height reporter first in a full document head', () => {
        const doc = buildQaapVisualSrcdoc('<!doctype html><html><head><title>T</title></head><body>x</body></html>', 'dark');
        const headAt = doc.indexOf('<head>');
        const cspAt = doc.indexOf('http-equiv="Content-Security-Policy"');
        expect(cspAt).to.be.greaterThan(headAt);
        expect(doc.indexOf('<title>T</title>')).to.be.greaterThan(cspAt);
        expect(doc).to.include(`content="${QAAP_VISUAL_CSP}"`);
        expect(doc).to.include('<meta name="color-scheme" content="dark">');
        expect(doc).to.include(QAAP_VISUAL_HEIGHT_MESSAGE);
    });

    it('keeps the CSP free of network hosts other than the pinned CDNs and Google Fonts', () => {
        expect(QAAP_VISUAL_CSP).to.include('default-src \'none\'');
        expect(QAAP_VISUAL_CSP).to.include('https://cdn.jsdelivr.net').and.to.include('https://cdnjs.cloudflare.com').and.to.include('https://unpkg.com');
        expect(QAAP_VISUAL_CSP).to.include('connect-src \'none\'');
        expect(QAAP_VISUAL_CSP).to.not.include('*');
    });

    it('wraps a fragment in a complete document with the CSP first', () => {
        const doc = buildQaapVisualSrcdoc('<p>Hello</p>', 'light');
        expect(doc.startsWith('<!doctype html><html><head>')).to.equal(true);
        expect(doc).to.include('<body><p>Hello</p></body>');
        expect(doc).to.include('<meta name="color-scheme" content="light">');
    });

    it('adds a head when the document has an html element but no head', () => {
        const doc = buildQaapVisualSrcdoc('<html lang="en"><body>x</body></html>', 'light');
        expect(doc.startsWith('<html lang="en"><head>')).to.equal(true);
        expect(doc).to.include('</head><body>x</body>');
    });

    it('reads a height report and clamps it, flagging a clamped one', () => {
        expect(readQaapVisualHeightMessage({ type: QAAP_VISUAL_HEIGHT_MESSAGE, height: 400 })).to.deep.equal({ height: 400, clamped: false });
        expect(readQaapVisualHeightMessage({ type: QAAP_VISUAL_HEIGHT_MESSAGE, height: 90 })).to.deep.equal({ height: 120, clamped: false });
        expect(readQaapVisualHeightMessage({ type: QAAP_VISUAL_HEIGHT_MESSAGE, height: 5000 })).to.deep.equal({ height: 1200, clamped: true });
        expect(readQaapVisualHeightMessage({ type: 'other', height: 400 })).to.equal(undefined);
        expect(readQaapVisualHeightMessage('qaap-visual-height')).to.equal(undefined);
    });

    it('parses the tool-call input, and yields nothing while it streams', () => {
        expect(parseQaapTranscriptVisualInput('{"html":"<p>x</p>","title":"Sales"}')).to.deep.equal({ html: '<p>x</p>', title: 'Sales' });
        expect(parseQaapTranscriptVisualInput('{"html":"<p>x')).to.equal(undefined);
        expect(parseQaapTranscriptVisualInput('{"title":"no html"}')).to.equal(undefined);
        expect(parseQaapTranscriptVisualInput(undefined)).to.equal(undefined);
    });

    it('treats only a Rendered confirmation as success', () => {
        expect(isQaapVisualResultOk('Rendered "Sales" in the chat (2 KiB).')).to.equal(true);
        expect(isQaapVisualResultOk('html_render needs a non-empty "html" string.')).to.equal(false);
        expect(isQaapVisualResultOk(undefined)).to.equal(false);
    });
});
