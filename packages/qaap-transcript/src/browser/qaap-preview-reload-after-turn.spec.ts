// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { QaapPreviewReloadAfterTurnTracker, type QaapPreviewReloadSummary } from '../common/qaap-preview-reload-after-turn';
import { qaapPreviewDocumentHasLiveReload } from './qaap-preview-live-reload-detect';

function summary(status: QaapPreviewReloadSummary['status'], added = 0, removed = 0): QaapPreviewReloadSummary {
    return { id: 'c1', status, linesAdded: added, linesRemoved: removed };
}

describe('qaap preview reload after an editing turn', () => {

    describe('tracker', () => {
        it('fires once when a turn ends having changed the diff', () => {
            const tracker = new QaapPreviewReloadAfterTurnTracker();
            expect(tracker.observe(summary('idle', 10, 2))).to.equal(false);
            expect(tracker.observe(summary('streaming', 10, 2))).to.equal(false);
            expect(tracker.observe(summary('streaming', 14, 2))).to.equal(false);
            expect(tracker.observe(summary('idle', 22, 5))).to.equal(true);
            expect(tracker.observe(summary('idle', 22, 5))).to.equal(false);
        });

        it('does not fire for a turn that changed no file (a question, a review)', () => {
            const tracker = new QaapPreviewReloadAfterTurnTracker();
            tracker.observe(summary('streaming', 3, 1));
            expect(tracker.observe(summary('idle', 3, 1))).to.equal(false);
        });

        it('fires for a failed turn that still wrote files', () => {
            const tracker = new QaapPreviewReloadAfterTurnTracker();
            tracker.observe(summary('streaming'));
            expect(tracker.observe(summary('failed', 4, 0))).to.equal(true);
        });

        it('counts diff stats that arrive shortly after the turn ended, but not much later', () => {
            let now = 0;
            const tracker = new QaapPreviewReloadAfterTurnTracker(() => now);
            tracker.observe(summary('streaming'));
            expect(tracker.observe(summary('idle'))).to.equal(false);
            now = 5_000;
            expect(tracker.observe(summary('idle', 7, 0))).to.equal(true);

            tracker.observe(summary('streaming', 7, 0));
            expect(tracker.observe(summary('idle', 7, 0))).to.equal(false);
            now += QaapPreviewReloadAfterTurnTracker.LATE_DIFF_WINDOW_MS + 1;
            expect(tracker.observe(summary('idle', 9, 0))).to.equal(false);
        });
    });

    describe('live-reload detection', () => {
        let disableJSDOM: () => void;

        before(() => {
            disableJSDOM = enableJSDOM();
        });

        after(() => {
            disableJSDOM();
        });

        it('recognizes pages that already update themselves', () => {
            const vite = document.implementation.createHTMLDocument('vite');
            const script = vite.createElement('script');
            script.setAttribute('src', '/qaap-preview/u-a-w-b-p-c-x-d-0000000/@vite/client');
            vite.head.append(script);
            expect(qaapPreviewDocumentHasLiveReload(vite, undefined)).to.equal(true);
            const next = document.implementation.createHTMLDocument('next');
            expect(qaapPreviewDocumentHasLiveReload(next, { __NEXT_HMR_CB: () => undefined } as unknown as Window)).to.equal(true);
        });

        it('treats a plain static page as needing a reload', () => {
            const page = document.implementation.createHTMLDocument('static');
            const script = page.createElement('script');
            script.setAttribute('src', './app.js?v=4');
            page.head.append(script);
            expect(qaapPreviewDocumentHasLiveReload(page, {} as Window)).to.equal(false);
        });
    });
});
