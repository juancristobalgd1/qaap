// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import {
    positionStickyComposerPopover,
    resolveLiveStickyComposerAnchor,
} from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import { pickerPopoverHeight } from './qaap-composer-model-picker';

/**
 * The one placement for the picker, used on open, on every repaint (rail, search, effort), on resize and on every
 * visual viewport change (keyboard): the height is set first, then the popover is placed with its bottom edge 8px
 * over the pill (over the composer box on mobile, with its width) and its left edge on the pill, clamped 16px inside
 * the viewport. The list scrolls inside the fixed height.
 *
 * The anchor is looked up again every time: a composer that was re-rendered since the tap leaves the original pill
 * detached (empty rect), and the visible pill takes over. With no visible pill nothing is placed, so the popover
 * never falls to the top-left corner of the page.
 */
export function placePickerAbove(popover: HTMLElement, anchor: HTMLElement | undefined): void {
    if (!popover.classList.contains('qaap-sticky-composer-sheet-popover')) {
        return;
    }
    const live = resolveLiveStickyComposerAnchor(anchor);
    if (!live) {
        return;
    }
    // The shared popover positioning reads these flags on every resize and scroll too.
    popover.dataset.placement = 'above-start';
    const mobile = matchesMobileNarrowViewport();
    if (mobile) {
        popover.dataset.placementBox = 'composer';
    } else {
        delete popover.dataset.placementBox;
    }
    const box = mobile ? live.closest('.theia-mobile-projects-sticky-composer-card, .theia-mobile-projects-sticky-composer-column') : undefined;
    const boxRect = box?.getBoundingClientRect();
    const referenceTop = boxRect && boxRect.height > 0 ? boxRect.top : live.getBoundingClientRect().top;
    // Space above the pill is measured inside the visual viewport: with the keyboard up it is the visible part only.
    const viewport = window.visualViewport;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportHeight = viewport?.height ?? window.innerHeight;
    popover.style.height = `${pickerPopoverHeight(referenceTop - viewportTop, viewportHeight)}px`;
    positionStickyComposerPopover(popover, live, 'start', Math.min(560, window.innerWidth - 32));
}
