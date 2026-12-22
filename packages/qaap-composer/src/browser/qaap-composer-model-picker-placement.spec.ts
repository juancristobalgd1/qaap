// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    positionStickyComposerPopover,
    resolveStickyComposerButtonRow,
} from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import { pickerPopoverHeight } from './qaap-composer-model-picker';
import { placePickerAbove } from './qaap-composer-picker-placement';

interface BoxRect {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

function rectOf(box: BoxRect): () => DOMRect {
    return (): DOMRect => ({
        x: box.left, y: box.top, left: box.left, top: box.top,
        width: box.width, height: box.height,
        right: box.left + box.width, bottom: box.top + box.height,
        toJSON: () => ({}),
    }) as DOMRect;
}

function setViewport(width: number, height: number): void {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
    Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({ matches: query.includes('767px') && width <= 767, media: query }),
    });
}

/** The "+" menu as the attach menu mounts it: a popover measured by its own content width. */
function mountAttachMenu(contentWidth: number): HTMLElement {
    const menu = document.createElement('div');
    menu.className = 'theia-mobile-projects-sticky-composer-attach-menu';
    menu.dataset.placement = 'above-start';
    Object.defineProperty(menu, 'offsetWidth', { configurable: true, get: () => contentWidth });
    Object.defineProperty(menu, 'offsetHeight', { configurable: true, get: () => 240 });
    document.body.append(menu);
    return menu;
}

interface MountedComposer {
    readonly card: HTMLElement;
    readonly attach: HTMLElement;
    readonly pill: HTMLElement;
}

/** A composer card at the bottom of the viewport: the "+" button and the harness pill share the button row. */
function mountComposer(card: BoxRect, attach: BoxRect, pill: BoxRect): MountedComposer {
    const cardEl = document.createElement('div');
    cardEl.className = 'theia-mobile-projects-sticky-composer-card';
    cardEl.getBoundingClientRect = rectOf(card);
    const attachEl = document.createElement('button');
    attachEl.className = 'theia-mobile-projects-sticky-composer-attach';
    attachEl.getBoundingClientRect = rectOf(attach);
    const pillEl = document.createElement('button');
    pillEl.className = 'theia-mobile-projects-sticky-composer-agent';
    pillEl.getBoundingClientRect = rectOf(pill);
    cardEl.append(attachEl, pillEl);
    document.body.append(cardEl);
    return { card: cardEl, attach: attachEl, pill: pillEl };
}

function mountPopover(): HTMLElement {
    const popover = document.createElement('div');
    popover.className = 'qaap-sticky-composer-sheet-popover';
    Object.defineProperty(popover, 'offsetHeight', { configurable: true, get: () => parseFloat(popover.style.height) || 0 });
    Object.defineProperty(popover, 'offsetWidth', { configurable: true, get: () => 400 });
    document.body.append(popover);
    return popover;
}

/** The composer of a 390px phone: the box spans the viewport less 8px each side, the button row sits at its foot. */
const PHONE_CARD: BoxRect = { left: 8, top: 640, width: 374, height: 140 };
const PHONE_ATTACH: BoxRect = { left: 20, top: 730, width: 40, height: 40 };
const PHONE_PILL: BoxRect = { left: 66, top: 730, width: 200, height: 40 };

describe('qaap-composer-model-picker placement', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        setViewport(1280, 800);
    });

    afterEach(() => {
        document.body.replaceChildren();
        disableJSDOM();
    });

    describe('shared anchor with the "+" menu', () => {
        it('resolves the "+" button of the same composer box as the row anchor', () => {
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            expect(resolveStickyComposerButtonRow(composer.pill)).to.equal(composer.attach);
        });

        it('falls back to the pill where the composer has no visible "+" button', () => {
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            composer.attach.getBoundingClientRect = rectOf({ left: 0, top: 0, width: 0, height: 0 });
            expect(resolveStickyComposerButtonRow(composer.pill)).to.equal(composer.pill);
        });

        it('a caller that measured the pill places the popover on the "+" row all the same', () => {
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            const popover = mountPopover();
            popover.dataset.placement = 'above-start';
            positionStickyComposerPopover(popover, composer.pill, 'start', 200);
            expect(parseFloat(popover.style.top) + popover.offsetHeight).to.equal(PHONE_ATTACH.top - 6);
            expect(popover.style.left).to.equal(`${PHONE_ATTACH.left}px`);
        });

        for (const viewportWidth of [360, 390, 430, 435]) {
            it(`at ${viewportWidth}px the picker and the "+" menu share the bottom edge and the left edge (±1px)`, () => {
                setViewport(viewportWidth, 844);
                const card: BoxRect = { left: 8, top: 640, width: viewportWidth - 16, height: 140 };
                const attach: BoxRect = { left: 20, top: 730, width: 40, height: 40 };
                const composer = mountComposer(card, attach, { left: 66, top: 730, width: 200, height: 40 });
                const picker = mountPopover();
                placePickerAbove(picker, composer.pill);

                const menu = mountAttachMenu(240);
                positionStickyComposerPopover(menu, composer.attach, 'start', 200);

                const pickerBottom = parseFloat(picker.style.top) + parseFloat(picker.style.height);
                const menuBottom = parseFloat(menu.style.top) + menu.offsetHeight;
                expect(Math.abs(pickerBottom - menuBottom)).to.be.at.most(1);
                expect(pickerBottom).to.equal(attach.top - 6);
                expect(Math.abs(parseFloat(picker.style.left) - parseFloat(menu.style.left))).to.be.at.most(1);
                expect(parseFloat(picker.style.left)).to.equal(attach.left);
            });
        }

        it('at 1280px the picker and the "+" menu share the bottom and left edge too', () => {
            // A reading column of 760px: the button sits far enough from the right edge for the 560px picker.
            const attach: BoxRect = { left: 300, top: 740, width: 40, height: 40 };
            const composer = mountComposer({ left: 280, top: 700, width: 760, height: 120 }, attach, { left: 350, top: 740, width: 200, height: 40 });
            const picker = mountPopover();
            placePickerAbove(picker, composer.pill);
            const menu = mountAttachMenu(240);
            positionStickyComposerPopover(menu, composer.attach, 'start', 200);

            expect(parseFloat(picker.style.top) + parseFloat(picker.style.height)).to.equal(attach.top - 6);
            expect(parseFloat(menu.style.top) + menu.offsetHeight).to.equal(attach.top - 6);
            expect(picker.style.left).to.equal(menu.style.left);
        });
    });

    describe('mobile (390px)', () => {
        it('takes the composer box width from the "+" button edge to the box right edge', () => {
            setViewport(390, 844);
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            const picker = mountPopover();
            placePickerAbove(picker, composer.pill);

            // The box right edge is 382; from the button's left edge 20 that is 362, within the 374px viewport less 16.
            expect(picker.style.getPropertyValue('--qaap-popover-box-width')).to.equal('362px');
            expect(picker.style.left).to.equal('20px');
        });

        it('keeps the picker 6px above the "+" button row and inside the viewport', () => {
            setViewport(390, 844);
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            const picker = mountPopover();
            placePickerAbove(picker, composer.pill);

            const bottom = parseFloat(picker.style.top) + parseFloat(picker.style.height);
            expect(bottom).to.equal(730 - 6);
            expect(parseFloat(picker.style.top)).to.be.at.least(8);
        });
    });

    describe('desktop', () => {
        it('at 1280px the picker follows the button row: bottom 6px above it, left edge on it', () => {
            const composer = mountComposer(
                { left: 880, top: 700, width: 380, height: 120 },
                { left: 900, top: 740, width: 40, height: 40 },
                { left: 940, top: 740, width: 200, height: 40 },
            );
            const picker = mountPopover();
            placePickerAbove(picker, composer.pill);

            expect(picker.style.getPropertyValue('--qaap-popover-box-width')).to.equal('');
            expect(parseFloat(picker.style.top) + parseFloat(picker.style.height)).to.equal(740 - 6);
            // The 560px popover cannot start past 1280 - 560 - 8 = 712px.
            expect(picker.style.left).to.equal('712px');
        });

        it('at 1280px a button near the left keeps its own left edge', () => {
            const composer = mountComposer(
                { left: 280, top: 700, width: 380, height: 120 },
                { left: 300, top: 740, width: 40, height: 40 },
                { left: 350, top: 740, width: 200, height: 40 },
            );
            const picker = mountPopover();
            placePickerAbove(picker, composer.pill);

            expect(picker.style.left).to.equal('300px');
        });
    });

    it('keeps one popover height for every harness, 440px where there is room', () => {
        expect(pickerPopoverHeight(756, 812)).to.equal(440);
        const composer = mountComposer(PHONE_CARD, { left: 20, top: 756, width: 40, height: 40 }, PHONE_PILL);
        setViewport(390, 812);
        const picker = mountPopover();
        placePickerAbove(picker, composer.pill);
        expect(picker.style.height).to.equal('440px');
        expect(parseFloat(picker.style.top) + 440).to.equal(756 - 6);
    });

    it('caps the height at the space above the button row when the row sits low', () => {
        setViewport(390, 812);
        const composer = mountComposer(PHONE_CARD, { left: 20, top: 300, width: 40, height: 40 }, PHONE_PILL);
        const picker = mountPopover();
        placePickerAbove(picker, composer.pill);

        // Height: the space above the row (300 - 6 gap) less the 24px the picker keeps free; top: row bottom gap minus height.
        expect(picker.style.height).to.equal(`${300 - 8 - 16}px`);
        expect(picker.style.top).to.equal(`${300 - 6 - (300 - 8 - 16)}px`);
    });

    it('keeps the height and the top the same after opening and switching the rail', () => {
        const composer = mountComposer(
            { left: 880, top: 700, width: 380, height: 120 },
            { left: 900, top: 748, width: 40, height: 40 },
            { left: 940, top: 748, width: 200, height: 40 },
        );
        const popover = mountPopover();
        Object.defineProperty(popover, 'offsetWidth', { configurable: true, get: () => 560 });

        placePickerAbove(popover, composer.pill);
        const opened = { height: popover.style.height, top: popover.style.top };
        // A rail switch repaints the picker: the content changes, the placement must not.
        popover.append(document.createElement('div'));
        placePickerAbove(popover, composer.pill);
        expect({ height: popover.style.height, top: popover.style.top }).to.deep.equal(opened);
        expect(opened.height).to.equal('440px');
        expect(parseFloat(opened.top) + 440).to.equal(748 - 6);
    });

    describe('anchor that was re-rendered between the tap and the placement', () => {
        it('opens over the composer box with its width when the tapped pill was replaced by the repaint', () => {
            setViewport(375, 800);
            const stale = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            const popover = mountPopover();
            // The composer repaints (keyboard closing re-lays it out): the tapped pill leaves the page.
            stale.card.remove();
            mountComposer({ left: 8, top: 660, width: 359, height: 140 }, { left: 20, top: 750, width: 40, height: 40 }, { left: 66, top: 750, width: 200, height: 40 });

            placePickerAbove(popover, stale.pill);

            expect(popover.style.left).to.equal('20px');
            // 6px over the live "+" button row, never the top of the page.
            expect(parseFloat(popover.style.top) + parseFloat(popover.style.height)).to.equal(750 - 6);
            expect(parseFloat(popover.style.top)).to.be.greaterThan(16);
        });

        it('finds the visible pill when the opener passed no anchor', () => {
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
            const popover = mountPopover();

            placePickerAbove(popover, undefined);

            expect(popover.dataset.placement).to.equal('above-start');
            expect(parseFloat(popover.style.top) + parseFloat(popover.style.height)).to.equal(730 - 6);
            expect(composer.pill.isConnected).to.equal(true);
        });

        it('keeps the last placement instead of dropping to the corner when no pill is visible', () => {
            const composer = mountComposer(PHONE_CARD, PHONE_ATTACH, PHONE_PILL);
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

        it('measures the space above the button row inside the visual viewport when the keyboard is up', () => {
            setViewport(375, 800);
            Object.defineProperty(window, 'visualViewport', {
                configurable: true,
                value: { offsetTop: 0, offsetLeft: 0, width: 375, height: 500 },
            });
            try {
                const composer = mountComposer(
                    { left: 8, top: 380, width: 359, height: 110 },
                    { left: 20, top: 400, width: 40, height: 40 },
                    { left: 66, top: 400, width: 200, height: 40 },
                );
                const popover = mountPopover();

                placePickerAbove(popover, composer.pill);

                // 70% of the visible 500px (350) is below the 440 cap and below the 400 - 24 space above the row.
                expect(popover.style.height).to.equal('350px');
                expect(parseFloat(popover.style.top) + 350).to.equal(400 - 6);
            } finally {
                Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
            }
        });
    });
});
