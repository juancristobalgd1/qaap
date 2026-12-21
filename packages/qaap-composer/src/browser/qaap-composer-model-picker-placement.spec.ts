// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { positionStickyComposerPopover } from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import { pickerPopoverHeight } from './qaap-composer-model-picker';
import { placePickerAbove } from './qaap-composer-picker-placement';

interface PillRect {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

/** Places the picker popover the way the picker does: above the pill, width capped by the viewport. */
function placePicker(viewportWidth: number, pill: PillRect, popoverHeight: number): HTMLElement {
    const width = Math.min(560, viewportWidth - 32);
    const popover = document.createElement('div');
    popover.className = 'qaap-sticky-composer-sheet-popover';
    popover.dataset.placement = 'above-start';
    Object.defineProperty(popover, 'offsetWidth', { configurable: true, get: () => width });
    Object.defineProperty(popover, 'offsetHeight', { configurable: true, get: () => popoverHeight });
    const anchor = document.createElement('button');
    anchor.getBoundingClientRect = (): DOMRect => ({
        x: pill.left, y: pill.top, left: pill.left, top: pill.top,
        width: pill.width, height: pill.height,
        right: pill.left + pill.width, bottom: pill.top + pill.height,
        toJSON: () => ({}),
    }) as DOMRect;
    document.body.append(popover, anchor);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: viewportWidth });
    positionStickyComposerPopover(popover, anchor, 'start', Math.min(560, viewportWidth - 32));
    return popover;
}

describe('qaap-composer-model-picker placement', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        document.body.replaceChildren();
        disableJSDOM();
    });

    it('at 375px the popover bottom sits 8px above the pill and its left edge is clamped 16px inside', () => {
        const pill = { left: 59, top: 756, width: 200, height: 44 };
        const popover = placePicker(375, pill, 300);
        expect(popover.style.top).to.equal(`${pill.top - 8 - 300}px`);
        expect(popover.style.left).to.equal('16px');
    });

    it('at 1280px the popover follows the pill: bottom 8px above it, left edge on the pill', () => {
        const pill = { left: 900, top: 740, width: 260, height: 44 };
        const popover = placePicker(1280, pill, 320);
        expect(popover.style.top).to.equal(`${pill.top - 8 - 320}px`);
        // The 560px popover cannot start past 1280 - 560 - 16 = 704px.
        expect(popover.style.left).to.equal('704px');
    });

    it('at 1280px a pill near the left keeps its own left edge', () => {
        const pill = { left: 300, top: 740, width: 260, height: 44 };
        const popover = placePicker(1280, pill, 320);
        expect(popover.style.left).to.equal('300px');
        expect(popover.style.top).to.equal(`${pill.top - 8 - 320}px`);
    });

    it('keeps one popover height for every harness, 440px where there is room', () => {
        expect(pickerPopoverHeight(756, 812)).to.equal(440);
        const pill = { left: 59, top: 756, width: 200, height: 44 };
        const popover = placePicker(375, pill, pickerPopoverHeight(pill.top, 812));
        expect(popover.style.top).to.equal(`${pill.top - 8 - 440}px`);
        expect(parseFloat(popover.style.top) + 440).to.equal(pill.top - 8);
    });

    it('caps the height at the space above the pill less 16px when the pill sits low', () => {
        const pill = { left: 59, top: 300, width: 200, height: 44 };
        const height = pickerPopoverHeight(pill.top, 812);
        expect(height).to.equal(300 - 8 - 16);
        const popover = placePicker(375, pill, height);
        expect(popover.style.top).to.equal('16px');
    });

    it('keeps the height and the top the same after opening and switching the rail', () => {
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
        const popover = document.createElement('div');
        popover.className = 'qaap-sticky-composer-sheet-popover';
        Object.defineProperty(popover, 'offsetHeight', { configurable: true, get: () => parseFloat(popover.style.height) || 0 });
        Object.defineProperty(popover, 'offsetWidth', { configurable: true, get: () => 560 });
        const anchor = document.createElement('button');
        anchor.getBoundingClientRect = (): DOMRect => ({
            x: 900, y: 748, left: 900, top: 748, width: 260, height: 44, right: 1160, bottom: 792, toJSON: () => ({}),
        }) as DOMRect;
        document.body.append(popover, anchor);

        placePickerAbove(popover, anchor);
        const opened = { height: popover.style.height, top: popover.style.top };
        // A rail switch repaints the picker: the content changes, the placement must not.
        popover.append(document.createElement('div'));
        placePickerAbove(popover, anchor);
        expect({ height: popover.style.height, top: popover.style.top }).to.deep.equal(opened);
        expect(opened.height).to.equal('440px');
        expect(parseFloat(opened.top) + 440).to.equal(748 - 8);
    });
    describe('anchor that was re-rendered between the tap and the placement', () => {
        function rectOf(left: number, top: number, width: number, height: number): () => DOMRect {
            return (): DOMRect => ({
                x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}),
            }) as DOMRect;
        }

        function mountPopover(): HTMLElement {
            const popover = document.createElement('div');
            popover.className = 'qaap-sticky-composer-sheet-popover';
            Object.defineProperty(popover, 'offsetHeight', { configurable: true, get: () => parseFloat(popover.style.height) || 0 });
            Object.defineProperty(popover, 'offsetWidth', { configurable: true, get: () => 400 });
            document.body.append(popover);
            return popover;
        }

        /** A composer card (box) with its harness and model pill, at the bottom of a 375x800 viewport. */
        function mountComposer(): { readonly card: HTMLElement; readonly pill: HTMLElement } {
            const card = document.createElement('div');
            card.className = 'theia-mobile-projects-sticky-composer-card';
            card.getBoundingClientRect = rectOf(8, 640, 359, 140);
            const pill = document.createElement('button');
            pill.className = 'theia-mobile-projects-sticky-composer-agent';
            pill.getBoundingClientRect = rectOf(59, 730, 200, 40);
            card.append(pill);
            document.body.append(card);
            return { card, pill };
        }

        beforeEach(() => {
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
            Object.defineProperty(window, 'matchMedia', {
                configurable: true,
                value: (query: string) => ({ matches: query.includes('767px'), media: query }),
            });
        });

        it('opens over the composer box with its width when the tapped pill was replaced by the repaint', () => {
            const stale = mountComposer();
            const popover = mountPopover();
            // The composer repaints (keyboard closing re-lays it out): the tapped pill leaves the page.
            stale.card.remove();
            const live = mountComposer();
            live.card.getBoundingClientRect = rectOf(8, 660, 359, 140);

            placePickerAbove(popover, stale.pill);

            expect(popover.style.getPropertyValue('--qaap-popover-box-width')).to.equal('343px');
            expect(popover.style.left).to.equal('16px');
            // 8px over the composer box, never the top of the page.
            expect(parseFloat(popover.style.top) + parseFloat(popover.style.height)).to.equal(660 - 8);
            expect(parseFloat(popover.style.top)).to.be.greaterThan(16);
        });

        it('finds the visible pill when the opener passed no anchor', () => {
            const live = mountComposer();
            const popover = mountPopover();

            placePickerAbove(popover, undefined);

            expect(popover.dataset.placement).to.equal('above-start');
            expect(parseFloat(popover.style.top) + parseFloat(popover.style.height)).to.equal(640 - 8);
            expect(live.pill.isConnected).to.equal(true);
        });

        it('keeps the last placement instead of dropping to the corner when no pill is visible', () => {
            const composer = mountComposer();
            const popover = mountPopover();
            placePickerAbove(popover, composer.pill);
            const placed = { top: popover.style.top, left: popover.style.left, height: popover.style.height };

            composer.card.remove();
            placePickerAbove(popover, composer.pill);

            expect({ top: popover.style.top, left: popover.style.left, height: popover.style.height }).to.deep.equal(placed);
        });

        it('does not place against an anchor with an empty rect', () => {
            const popover = mountPopover();
            const orphan = document.createElement('button');
            orphan.className = 'theia-mobile-projects-sticky-composer-agent';
            document.body.append(orphan);

            placePickerAbove(popover, orphan);

            expect(popover.style.top).to.equal('');
            expect(popover.style.left).to.equal('');
        });

        it('measures the space above the box inside the visual viewport when the keyboard is up', () => {
            Object.defineProperty(window, 'visualViewport', {
                configurable: true,
                value: { offsetTop: 0, offsetLeft: 0, width: 375, height: 500 },
            });
            try {
                const composer = mountComposer();
                composer.card.getBoundingClientRect = rectOf(8, 380, 359, 110);
                const popover = mountPopover();

                placePickerAbove(popover, composer.pill);

                // 70% of the visible 500px (350) is below the 440 cap and below the 380 - 24 space above the box.
                expect(popover.style.height).to.equal('350px');
                expect(parseFloat(popover.style.top) + 350).to.equal(380 - 8);
            } finally {
                Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
            }
        });
    });
});
