// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { QaapPreviewReloadAfterTurnTracker, type QaapPreviewReloadSummary } from '../common/qaap-preview-reload-after-turn';
import {
    type PreviewReloadSurface,
    qaapPreviewDocumentHasLiveReload,
    forceReloadPreviewSurface,
    reloadPreviewSurfaceAfterTurn,
    resolvePreviewSurfacesToReloadAfterTurn,
    shouldReloadPreviewAfterTurn,
} from './qaap-preview-live-reload-detect';
import { QaapPreviewNewVersionNotices } from './qaap-preview-new-version';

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

    describe('shouldReloadPreviewAfterTurn', () => {
        let disableJSDOM: () => void;

        before(() => {
            disableJSDOM = enableJSDOM();
        });

        after(() => {
            disableJSDOM();
        });

        const windowAt = (href: string): Window => ({ location: { href } } as unknown as Window);

        it('reloads a static project page', () => {
            const page = document.implementation.createHTMLDocument('static');
            page.body.innerHTML = '<h1>Project</h1><p>Static content.</p>';
            expect(shouldReloadPreviewAfterTurn(page, windowAt('http://127.0.0.1:3000/app/'))).to.equal(true);
        });

        it('does not reload a frame parked at about:blank', () => {
            const page = document.implementation.createHTMLDocument('parked');
            page.body.innerHTML = '<h1>Project</h1><p>Static content.</p>';
            expect(shouldReloadPreviewAfterTurn(page, windowAt('about:blank'))).to.equal(false);
        });

        it('does not reload a page that already live-reloads', () => {
            const vite = document.implementation.createHTMLDocument('vite');
            const script = vite.createElement('script');
            script.setAttribute('src', '/@vite/client');
            vite.head.append(script);
            expect(shouldReloadPreviewAfterTurn(vite, windowAt('http://127.0.0.1:3000/'))).to.equal(false);
        });

        it('does not reload Qaap\'s own preview-gone proxy failure page', () => {
            const gone = document.implementation.createHTMLDocument('gone');
            gone.body.textContent = 'This preview belongs to another execution.';
            expect(shouldReloadPreviewAfterTurn(gone, windowAt('http://127.0.0.1:3000/'))).to.equal(false);
        });

        it('does not reload without a window', () => {
            const page = document.implementation.createHTMLDocument('none');
            page.body.innerHTML = '<h1>Project</h1><p>Static content.</p>';
            expect(shouldReloadPreviewAfterTurn(page, undefined)).to.equal(false);
        });
    });
});

describe('which preview reloads after an editing turn', () => {
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    interface FakeSurface extends PreviewReloadSurface {
        readonly bridgeRequests: () => number;
    }

    function surface(src: string, sameOriginDocument?: Document, onReload?: () => void): FakeSurface {
        let requests = 0;
        const frame: Record<string, unknown> = { src };
        if (sameOriginDocument) {
            frame.contentWindow = { location: { href: src, reload: onReload ?? (() => undefined) } };
            frame.contentDocument = sameOriginDocument;
        }
        return {
            frame: frame as unknown as HTMLIFrameElement,
            picker: { requestReloadAfterEdit: () => { requests++; return true; } },
            bridgeRequests: () => requests,
        };
    }

    const root = 'file:///work/app';
    const parentHref = 'http://localhost:3000/';

    it('reloads the bootstrap preview of the thread\'s own project', () => {
        const preview = surface('http://localhost:3000/qaap-preview/p1/');
        expect(resolvePreviewSurfacesToReloadAfterTurn({
            threadRootUri: root, bootstrapRootUri: root, bootstrapPreviewUrl: preview.frame.src,
            surfacesForPreviewUrl: () => [preview], activeSurface: () => undefined,
        })).to.deep.equal([preview]);
    });

    it('falls back to the preview on screen when the agent started the app itself', () => {
        const preview = surface('http://abc.localhost:3000/');
        expect(resolvePreviewSurfacesToReloadAfterTurn({
            threadRootUri: root, surfacesForPreviewUrl: () => [], activeSurface: () => preview,
        })).to.deep.equal([preview]);
    });

    it('never reloads the bootstrap preview of another project', () => {
        const other = surface('http://localhost:3000/qaap-preview/other/');
        expect(resolvePreviewSurfacesToReloadAfterTurn({
            threadRootUri: root, bootstrapRootUri: 'file:///work/other', bootstrapPreviewUrl: other.frame.src,
            surfacesForPreviewUrl: () => [other], activeSurface: () => other,
        })).to.deep.equal([]);
    });

    it('asks a cross-origin (isolated host) preview to reload through the bridge', () => {
        const preview = surface('http://abc.localhost:3000/');
        expect(reloadPreviewSurfaceAfterTurn(preview, parentHref)).to.equal('asked');
        expect(preview.bridgeRequests()).to.equal(1);
    });

    it('reloads a same-origin static preview directly and skips a suspended frame', () => {
        let reloads = 0;
        const page = document.implementation.createHTMLDocument('static');
        const preview = surface('http://localhost:3000/qaap-preview/p1/', page, () => { reloads++; });
        expect(reloadPreviewSurfaceAfterTurn(preview, parentHref)).to.equal('reloading');
        expect(reloads).to.equal(1);
        expect(preview.bridgeRequests()).to.equal(0);

        const parked = surface('about:blank');
        expect(reloadPreviewSurfaceAfterTurn(parked, parentHref)).to.equal('current');
        expect(parked.bridgeRequests()).to.equal(0);
    });
});

describe('preview new-version notice', () => {
    it('marks, notifies, and clears per conversation', () => {
        const notices = new QaapPreviewNewVersionNotices();
        const changes: string[] = [];
        notices.onDidChange(id => changes.push(id));
        notices.mark('c1');
        notices.mark('c1');
        expect(notices.has('c1')).to.equal(true);
        expect(notices.has('c2')).to.equal(false);
        notices.clear('c1');
        expect(notices.has('c1')).to.equal(false);
        expect(changes).to.deep.equal(['c1', 'c1']);
    });

    it('reloadNow clears the dot and asks the preview owner to reload', () => {
        const notices = new QaapPreviewNewVersionNotices();
        const reloaded: string[] = [];
        notices.setForceReloadHandler(id => reloaded.push(id));
        notices.mark('c1');
        notices.reloadNow('c1');
        expect(notices.has('c1')).to.equal(false);
        expect(reloaded).to.deep.equal(['c1']);
    });

    it('forces a cross-origin preview to navigate again', () => {
        const frame = { src: 'http://abc.localhost:3000/', contentWindow: undefined } as unknown as HTMLIFrameElement;
        let assigned = '';
        Object.defineProperty(frame, 'src', { get: () => 'http://abc.localhost:3000/', set: (value: string) => { assigned = value; } });
        forceReloadPreviewSurface({ frame, picker: { requestReloadAfterEdit: () => true } }, 'http://localhost:3000/');
        expect(assigned).to.equal('http://abc.localhost:3000/');
    });
});
