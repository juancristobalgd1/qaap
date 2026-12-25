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
    readQaapVisualToolResult,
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
        expect(cspAt).to.be.greaterThan(-1);
        expect(cspAt).to.be.lessThan(headAt);
        expect(doc.indexOf('<title>T</title>')).to.be.greaterThan(cspAt);
        expect(doc).to.include(`content="${QAAP_VISUAL_CSP}"`);
        expect(doc).to.include('<meta name="color-scheme" content="dark">');
        expect(doc).to.include(QAAP_VISUAL_HEIGHT_MESSAGE);
    });

    it('always starts with the security prefix, even when the agent puts script before head', () => {
        const prefix = buildQaapVisualSrcdoc('', 'light');
        const doc = buildQaapVisualSrcdoc('<script>x</script><head>', 'light');
        expect(doc.startsWith(prefix)).to.equal(true);
        expect(doc.indexOf('http-equiv="Content-Security-Policy"')).to.be.lessThan(doc.indexOf('<script>x</script>'));
        expect(doc.startsWith('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="')).to.equal(true);
    });

    it('starts with the security prefix when a comment hides a head tag before a script', () => {
        const prefix = buildQaapVisualSrcdoc('', 'dark');
        const doc = buildQaapVisualSrcdoc('<!--<head>--><script>x</script>', 'dark');
        expect(doc.startsWith(prefix)).to.equal(true);
        expect(doc.indexOf('http-equiv="Content-Security-Policy"')).to.be.lessThan(doc.indexOf('<script>x</script>'));
    });

    it('keeps the security prefix in front of a full document with its own doctype', () => {
        const prefix = buildQaapVisualSrcdoc('', 'light');
        const doc = buildQaapVisualSrcdoc('<!doctype html>\n<html><head><title>A</title></head><body>b</body></html>', 'light');
        expect(doc.startsWith(prefix)).to.equal(true);
        expect(doc.indexOf('http-equiv="Content-Security-Policy"')).to.be.lessThan(doc.indexOf('<title>A</title>'));
        expect(doc.slice(prefix.length)).to.equal('<!doctype html>\n<html><head><title>A</title></head><body>b</body></html>');
    });

    it('keeps the CSP free of network hosts other than the pinned CDNs and Google Fonts', () => {
        expect(QAAP_VISUAL_CSP).to.include('default-src \'none\'');
        expect(QAAP_VISUAL_CSP).to.include('https://cdn.jsdelivr.net').and.to.include('https://cdnjs.cloudflare.com').and.to.include('https://unpkg.com');
        expect(QAAP_VISUAL_CSP).to.include('connect-src \'none\'');
        expect(QAAP_VISUAL_CSP).to.not.include('*');
    });

    it('puts the security prefix before a fragment, which the parser wraps in a document', () => {
        const doc = buildQaapVisualSrcdoc('<p>Hello</p>', 'light');
        expect(doc.startsWith('<!doctype html><meta charset="utf-8">')).to.equal(true);
        expect(doc.endsWith('<p>Hello</p>')).to.equal(true);
        expect(doc).to.include('<meta name="color-scheme" content="light">');
    });

    it('puts the security prefix before an html element with no head', () => {
        const doc = buildQaapVisualSrcdoc('<html lang="en"><body>x</body></html>', 'light');
        expect(doc.startsWith('<!doctype html><meta charset="utf-8">')).to.equal(true);
        expect(doc.endsWith('<html lang="en"><body>x</body></html>')).to.equal(true);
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

    it('unwraps the MCP content array Claude Code stores for the call', () => {
        const stored = '[{"type":"text","text":"Rendered \\"Sales by month\\" in the chat (4 KiB)."}]';
        expect(readQaapVisualToolResult(stored)).to.deep.equal({ text: 'Rendered "Sales by month" in the chat (4 KiB).' });
        expect(isQaapVisualResultOk(stored)).to.equal(true);
    });

    it('joins the text parts of a content array and skips the others', () => {
        const parts = '[{"type":"image","data":"AAAA"},{"type":"text","text":"Rendered \\"A\\" in the chat (1 KiB)."},{"type":"text","text":"Second line."}]';
        expect(readQaapVisualToolResult(parts).text).to.equal('Rendered "A" in the chat (1 KiB).\nSecond line.');
        expect(isQaapVisualResultOk(parts)).to.equal(true);
        expect(isQaapVisualResultOk('[{"type":"image","data":"AAAA"}]')).to.equal(false);
    });

    it('reads an MCP result object: its content and its isError flag', () => {
        const ok = '{"content":[{"type":"text","text":"Rendered \\"B\\" in the chat (2 KiB)."}],"isError":false}';
        expect(readQaapVisualToolResult(ok)).to.deep.equal({ text: 'Rendered "B" in the chat (2 KiB).', failed: false });
        expect(isQaapVisualResultOk(ok)).to.equal(true);
        const failed = '{"content":[{"type":"text","text":"html_render needs a non-empty \\"html\\" string."}],"isError":true}';
        expect(readQaapVisualToolResult(failed)).to.deep.equal({ text: 'html_render needs a non-empty "html" string.', failed: true });
        expect(isQaapVisualResultOk(failed)).to.equal(false);
    });

    it('lets an error flag decide over the text, and falls back to the prefix without one', () => {
        expect(isQaapVisualResultOk('{"content":[{"type":"text","text":"Rendered \\"C\\" in the chat (1 KiB)."}],"isError":true}')).to.equal(false);
        expect(isQaapVisualResultOk('{"status":"failed","text":"Rendered \\"D\\" in the chat (1 KiB)."}')).to.equal(false);
        expect(isQaapVisualResultOk('{"status":"completed","text":"Rendered \\"E\\" in the chat (1 KiB)."}')).to.equal(true);
        expect(isQaapVisualResultOk('{"status":"completed","text":"nothing rendered"}')).to.equal(false);
    });

    it('unwraps a JSON string of a result and keeps plain text as it is', () => {
        expect(readQaapVisualToolResult('"Rendered \\"F\\" in the chat (1 KiB)."')).to.deep.equal({ text: 'Rendered "F" in the chat (1 KiB).' });
        expect(readQaapVisualToolResult('Error: the visual is too large.')).to.deep.equal({ text: 'Error: the visual is too large.' });
        expect(readQaapVisualToolResult('[not json')).to.deep.equal({ text: '[not json' });
        expect(readQaapVisualToolResult(undefined)).to.deep.equal({ text: '' });
        expect(isQaapVisualResultOk('Error: "Rendered" was not the start.')).to.equal(false);
    });
});
