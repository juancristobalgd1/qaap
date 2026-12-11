// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import * as sinon from 'sinon';
import { QAAP_OFFICE_CONTEXT } from '../common/qaap-office-apps';
import { bindOfficePageSelection, createOfficeSelection, selectionMenuLeft, SELECTION_MENU_INSET } from './office-selection';

const LABELS: Record<string, string> = {
    addToChat: 'Add to chat',
    ask: 'Ask',
    copy: 'Copy',
    copied: 'Copied',
    question: 'Ask about this selection',
    send: 'Send',
    cancel: 'Cancel',
    sent: 'Question sent.',
    added: 'Added to the conversation draft.',
    noComposer: 'Open a conversation.',
};

function fixture(): void {
    const attributes = Object.entries(LABELS).map(([key, value]) => `data-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}="${value}"`);
    document.body.innerHTML = `<div id="office-controls" ${attributes.join(' ')}></div>
        <div id="office-filename">report.docx</div><div id="office-floating-controls"></div>`;
}

function rect(top: number, left: number, width: number, height: number): DOMRect {
    return { top, left, width, height, bottom: top + height, right: left + width, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

/** jsdom has no layout, so the viewport and the anchor are given boxes. */
function layout(viewport: HTMLElement, scroller: HTMLElement, anchor: HTMLElement): void {
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 500 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 });
    scroller.getBoundingClientRect = () => rect(0, 0, 500, 500);
    viewport.getBoundingClientRect = () => rect(0, 0, 500, 500);
    anchor.getBoundingClientRect = () => rect(100, 50, 100, 20);
}

describe('office selection menu', () => {
    let disableJSDOM: () => void;
    let previousAbortController: typeof AbortController;
    let clock: sinon.SinonFakeTimers;
    let clipboard: { writeText: sinon.SinonStub };

    before(() => {
        disableJSDOM = enableJSDOM();
        // jsdom rejects the Node AbortSignal in addEventListener options, so the viewer gets its own AbortController.
        previousAbortController = globalThis.AbortController;
        globalThis.AbortController = window.AbortController;
        (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
            observe(): void { /* no layout in jsdom */ }
            disconnect(): void { /* no layout in jsdom */ }
        };
    });

    after(() => {
        delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
        globalThis.AbortController = previousAbortController;
        disableJSDOM();
    });

    beforeEach(() => {
        fixture();
        clock = sinon.useFakeTimers();
        clipboard = { writeText: sinon.stub().resolves() };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    });

    afterEach(() => {
        clock.restore();
        sinon.restore();
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    });

    function menuIn(viewport: HTMLElement): HTMLElement {
        return viewport.querySelector<HTMLElement>('.office-selection')!;
    }

    it('shows Add to chat, Ask and an icon-only Copy without a page label', () => {
        const viewport = document.createElement('section');
        const scroller = document.createElement('div');
        const anchor = document.createElement('p');
        viewport.append(scroller);
        scroller.append(anchor);
        document.body.append(viewport);
        layout(viewport, scroller, anchor);
        const selection = createOfficeSelection(viewport, scroller);

        selection.show(anchor, 'Page 2', 'Visible text');

        const menu = menuIn(viewport);
        expect(menu.hidden).to.equal(false);
        expect(menu.textContent).to.not.contain('Page');
        const copy = menu.querySelector<HTMLButtonElement>('.office-selection-copy')!;
        expect(copy.getAttribute('aria-label')).to.equal('Copy');
        expect(copy.textContent).to.equal('');
        expect(menu.querySelectorAll('.office-selection-action')).to.have.length(2);
        selection.dispose();
    });

    it('copies the selected text and shows Copied for about 1.2 seconds', async () => {
        const viewport = document.createElement('section');
        const scroller = document.createElement('div');
        const anchor = document.createElement('p');
        viewport.append(scroller);
        scroller.append(anchor);
        document.body.append(viewport);
        layout(viewport, scroller, anchor);
        const selection = createOfficeSelection(viewport, scroller);
        selection.show(anchor, 'Page 2', 'Visible text');

        menuIn(viewport).querySelector<HTMLButtonElement>('.office-selection-copy')!.click();
        await clock.tickAsync(0);

        expect(clipboard.writeText.calledOnceWith('Visible text')).to.equal(true);
        const copy = menuIn(viewport).querySelector<HTMLButtonElement>('.office-selection-copy')!;
        expect(copy.getAttribute('aria-label')).to.equal('Copied');
        clock.tick(1200);
        expect(copy.getAttribute('aria-label')).to.equal('Copy');
        selection.dispose();
    });

    it('sends the selection, file and location with Add to chat', async () => {
        const viewport = document.createElement('section');
        const scroller = document.createElement('div');
        const anchor = document.createElement('p');
        viewport.append(scroller);
        scroller.append(anchor);
        document.body.append(viewport);
        layout(viewport, scroller, anchor);
        const post = sinon.stub(window.parent, 'postMessage');
        const selection = createOfficeSelection(viewport, scroller);
        selection.show(anchor, 'Page 2', 'Visible text');

        menuIn(viewport).querySelector<HTMLButtonElement>('.office-selection-action')!.click();
        await clock.tickAsync(0);

        expect(post.calledOnce).to.equal(true);
        const request = post.firstCall.args[0];
        expect(request).to.include({ type: QAAP_OFFICE_CONTEXT, file: 'report.docx', selection: 'Page 2', text: 'Visible text' });
        selection.dispose();
    });

    it('hides when the selection is cleared', () => {
        const viewport = document.createElement('section');
        const scroller = document.createElement('div');
        const anchor = document.createElement('p');
        viewport.append(scroller);
        scroller.append(anchor);
        document.body.append(viewport);
        layout(viewport, scroller, anchor);
        const selection = createOfficeSelection(viewport, scroller);
        selection.show(anchor, 'Page 2', 'Visible text');

        selection.hide();

        expect(menuIn(viewport).hidden).to.equal(true);
        selection.dispose();
    });

    it('appears for a text selection inside a page and hides on Escape', () => {
        // The bar reads its scroller from the viewport's parent, as the real viewers do.
        const scroller = document.createElement('div');
        const viewport = document.createElement('section');
        const surface = document.createElement('div');
        const page = document.createElement('section');
        const paragraph = document.createElement('p');
        paragraph.textContent = 'Correction completa of the page';
        page.append(paragraph);
        surface.append(page);
        viewport.append(surface);
        scroller.append(viewport);
        document.body.append(scroller);
        layout(viewport, scroller, paragraph);
        const range = document.createRange();
        range.setStart(paragraph.firstChild!, 0);
        range.setEnd(paragraph.firstChild!, 10);
        const dispose = bindOfficePageSelection(viewport, surface, 'Page', element => element.closest('section') === page
            ? { element: page, number: 2, text: 'Correction' }
            : undefined);
        const original = range.cloneRange.bind(range);
        sinon.stub(range, 'cloneRange').callsFake(() => {
            const clone = original();
            clone.getBoundingClientRect = () => rect(100, 50, 100, 20);
            return clone;
        });
        sinon.stub(document, 'getSelection').returns({
            rangeCount: 1,
            isCollapsed: false,
            getRangeAt: () => range,
            toString: () => 'Correction',
        } as unknown as Selection);

        document.dispatchEvent(new window.Event('selectionchange'));
        clock.tick(130);

        const menu = menuIn(viewport);
        expect(menu.hidden).to.equal(false);
        expect(menu.textContent).to.not.contain('Page');
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
        expect(menu.hidden).to.equal(true);
        dispose();
    });
});

describe('office selection menu position', () => {
    const edges = { left: 100, right: 500 };

    it('centres the menu on its anchor when there is room', () => {
        expect(selectionMenuLeft(300, 200, edges)).to.equal(200);
    });

    it('keeps the menu inside the viewer with the inset at the left edge', () => {
        expect(selectionMenuLeft(105, 200, edges)).to.equal(edges.left + SELECTION_MENU_INSET);
        expect(selectionMenuLeft(-400, 200, edges)).to.equal(edges.left + SELECTION_MENU_INSET);
    });

    it('keeps the menu inside the viewer with the inset at the right edge', () => {
        expect(selectionMenuLeft(495, 200, edges)).to.equal(edges.right - 200 - SELECTION_MENU_INSET);
        expect(selectionMenuLeft(2000, 200, edges)).to.equal(edges.right - 200 - SELECTION_MENU_INSET);
    });

    it('pins a menu wider than the viewer to the left inset', () => {
        expect(selectionMenuLeft(300, 900, edges)).to.equal(edges.left + SELECTION_MENU_INSET);
    });
});
