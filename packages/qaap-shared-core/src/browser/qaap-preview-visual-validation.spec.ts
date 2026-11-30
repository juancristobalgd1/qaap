// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import {
    qaapPreviewDocumentIsProxyFailure,
    validateQaapPreviewDocument,
    type QaapPreviewElementSize,
} from './qaap-preview-visual-validation';

describe('validateQaapPreviewDocument', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM();
    });

    it('passes a simple accessible page', () => {
        document.body.innerHTML = '<h1>Dashboard</h1><p>Welcome to the project dashboard.</p><button>Continue</button>';
        const result = validateQaapPreviewDocument(document, { clientWidth: 1024 });
        expect(result.status).to.equal('passed');
        expect(result.readiness).to.equal('render_ready');
        expect(result.issues).to.deep.equal([]);
    });

    it('reports empty content and unnamed controls', () => {
        document.body.innerHTML = '<button aria-hidden="true"></button><input type="text">';
        const result = validateQaapPreviewDocument(document, { clientWidth: 1024 });
        expect(result.status).to.equal('failed');
        expect(result.readiness).to.equal('failed');
        expect(result.issues.some(issue => issue.includes('empty'))).to.equal(true);
        expect(result.issues.some(issue => issue.includes('accessible name'))).to.equal(true);
        expect(result.issues.some(issue => issue.includes('lack a label'))).to.equal(true);
    });

    it('recognizes a proxy execution mismatch as non-project content', () => {
        document.body.textContent = 'This preview belongs to another execution.';
        expect(qaapPreviewDocumentIsProxyFailure(document)).to.equal(true);
        expect(validateQaapPreviewDocument(document, { clientWidth: 1024 }).status).to.equal('failed');
        document.body.innerHTML = '<h1>Project dashboard</h1><p>Actual application content.</p>';
        expect(qaapPreviewDocumentIsProxyFailure(document)).to.equal(false);
    });

    it('fails an HTTP-200 render that recorded a JavaScript exception', () => {
        document.body.innerHTML = '<h1>Dashboard</h1><p>The server returned a complete HTML document.</p>';
        Object.defineProperty(window, '__qaapPreviewDiagnostics', {
            configurable: true,
            value: { errors: [{ kind: 'pageerror', message: 'fixture boom' }] },
        });
        const result = validateQaapPreviewDocument(document, { clientWidth: 1024 });
        expect(result.status).to.equal('failed');
        expect(result.readiness).to.equal('failed');
        expect(result.issues).to.include('pageerror: fixture boom');
    });

    describe('empty-page rule', () => {
        // jsdom has no layout engine, so every box reads as zero. Stub a rendered box for the
        // rule that depends on layout; the default reader keeps jsdom's zero boxes (unrendered).
        const laidOut = (): QaapPreviewElementSize => ({ width: 100, height: 20 });

        const isEmpty = (result: { readonly issues: readonly string[] }): boolean => result.issues.some(issue => issue.includes('empty'));

        it('does not call a minimal but valid page empty', () => {
            document.body.innerHTML = '<h1>Hola</h1>';
            const result = validateQaapPreviewDocument(document, { clientWidth: 1024 }, laidOut);
            expect(isEmpty(result)).to.equal(false);
            expect(result.status).to.equal('passed');
        });

        it('treats an empty body as empty', () => {
            document.body.innerHTML = '';
            const result = validateQaapPreviewDocument(document, { clientWidth: 1024 }, laidOut);
            expect(result.status).to.equal('failed');
            expect(isEmpty(result)).to.equal(true);
        });

        it('treats whitespace plus a hidden image as empty', () => {
            document.body.innerHTML = '   \n  <img src="missing.png" alt="" style="display:none">   ';
            const result = validateQaapPreviewDocument(document, { clientWidth: 1024 }, laidOut);
            expect(result.status).to.equal('failed');
            expect(isEmpty(result)).to.equal(true);
        });

        it('does not call a page empty when a sized canvas is rendered', () => {
            document.body.innerHTML = '<canvas width="100" height="50"></canvas>';
            const result = validateQaapPreviewDocument(document, { clientWidth: 1024 }, laidOut);
            expect(isEmpty(result)).to.equal(false);
        });

        it('keeps the empty finding when meaningful elements have no rendered box', () => {
            document.body.innerHTML = '<canvas width="100" height="50"></canvas>';
            const result = validateQaapPreviewDocument(document, { clientWidth: 1024 });
            expect(isEmpty(result)).to.equal(true);
        });

        it('treats fully transparent content as empty even when it has a rendered box', () => {
            document.body.innerHTML = '<h1>Hola</h1>';
            document.body.setAttribute('style', 'opacity:0');
            try {
                const result = validateQaapPreviewDocument(document, { clientWidth: 1024 }, laidOut);
                expect(isEmpty(result)).to.equal(true);
            } finally {
                document.body.removeAttribute('style');
            }
        });
    });
});
