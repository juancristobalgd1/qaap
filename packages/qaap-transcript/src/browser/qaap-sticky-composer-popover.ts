// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import {
    QAAP_MOBILE_VIEWPORT_INSET_CHANGE_EVENT,
} from '@theia/qaap-mobile-shell/lib/browser/mobile-keyboard-helper';

export type StickyComposerPopoverAlign = 'start' | 'end' | 'center';

interface StickyComposerViewportBounds {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
}

export interface StickyComposerPopoverPositionOptions {
    readonly align?: StickyComposerPopoverAlign;
    readonly minimumWidth?: number;
    readonly onAnchorUnavailable?: () => void;
    /** Shared with the dismissal handlers so both follow the same live anchor. */
    readonly liveAnchor?: StickyComposerLiveAnchor;
}

export function shouldUseStickyComposerDesktopPopover(anchor?: HTMLElement): anchor is HTMLElement {
    return !matchesMobileNarrowViewport() && anchor instanceof HTMLElement;
}

/** Agent chip inside the Cursor-style preview annotation popover footer. */
export function isStickyComposerAnnotationPopoverAnchor(anchor?: HTMLElement): anchor is HTMLElement {
    return anchor instanceof HTMLElement
        && anchor.closest('.qaap-preview-annotation-popover') instanceof HTMLElement;
}

/** The project link under the empty-chat welcome line; it opens the same Project / Branch / Run in popover as the header. */
export const QAAP_EMPTY_WELCOME_PROJECT_CLASS = 'qaap-empty-welcome-project';

/** Work Hub project control (header, or the empty-chat project link) — always open as an anchored popover. */
export function isWorkHubHeaderProjectPopoverAnchor(anchor?: HTMLElement): anchor is HTMLElement {
    return anchor instanceof HTMLElement
        && (anchor.classList.contains('theia-mobile-projects-header-project-switcher')
            || anchor.classList.contains('theia-mobile-projects-header-project')
            || anchor.classList.contains(QAAP_EMPTY_WELCOME_PROJECT_CLASS));
}

/** Codex-style model capability control — always open as a small anchored popover. */
export function isModelCapabilityPopoverAnchor(anchor?: HTMLElement): anchor is HTMLElement {
    return anchor instanceof HTMLElement
        && anchor.classList.contains('theia-mobile-projects-sticky-composer-model-capability');
}

/**
 * Prefer an anchored sheet popover when the viewport is wide enough for desktop
 * chrome, when the control lives inside the annotation comment popover
 * (narrow preview must not take over the Work Hub with a full-screen sheet),
 * when opening from the Work Hub header project button,
 * or when opening the model capability slider.
 * Working agents expand in place on the pill (not via this floating popover path).
 */
/** Harness and model pill of the composer: the picker floats above it on every width. */
export function isStickyComposerAgentPillPopoverAnchor(anchor?: HTMLElement): anchor is HTMLElement {
    return anchor instanceof HTMLElement
        && anchor.classList.contains('theia-mobile-projects-sticky-composer-agent');
}

export function shouldUseStickyComposerPopover(anchor?: HTMLElement): anchor is HTMLElement {
    return shouldUseStickyComposerDesktopPopover(anchor)
        || isStickyComposerAnnotationPopoverAnchor(anchor)
        || isWorkHubHeaderProjectPopoverAnchor(anchor)
        || isModelCapabilityPopoverAnchor(anchor)
        || isStickyComposerAgentPillPopoverAnchor(anchor);
}

function getStickyComposerViewportBounds(): StickyComposerViewportBounds {
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const left = viewport?.offsetLeft ?? 0;
    return {
        top,
        left,
        right: left + (viewport?.width ?? window.innerWidth),
        bottom: top + (viewport?.height ?? window.innerHeight),
    };
}

/** Class of the harness and model pill of the sticky composer: the anchor of the model picker. */
export const STICKY_COMPOSER_AGENT_PILL_CLASS = 'theia-mobile-projects-sticky-composer-agent';

/** Composer box (card, else column) that holds `anchor`: the picker opens over its width on mobile. */
const STICKY_COMPOSER_BOX_SELECTOR = '.theia-mobile-projects-sticky-composer-card, .theia-mobile-projects-sticky-composer-column';

/** Whether the anchor is in the page and has a box; a re-rendered or hidden anchor reports an empty rect. */
export function hasStickyComposerAnchorBox(anchor: HTMLElement | undefined): boolean {
    if (!anchor?.isConnected) {
        return false;
    }
    const rect = anchor.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

/**
 * The anchor a composer popover must measure against right now. The given anchor when it is still on screen;
 * otherwise (the composer was re-rendered between the tap and the positioning, or the opener passed none) the
 * visible harness and model pill: the one marked expanded, else the lowest one (the composer sits at the bottom).
 * Returns `undefined` when no composer pill is visible, so callers never place against an empty rect.
 */
export function resolveLiveStickyComposerAnchor(anchor: HTMLElement | undefined, root: ParentNode = document): HTMLElement | undefined {
    if (anchor && hasStickyComposerAnchorBox(anchor)) {
        return anchor;
    }
    if (anchor && !anchor.classList.contains(STICKY_COMPOSER_AGENT_PILL_CLASS)) {
        return undefined;
    }
    const pills = Array.from(root.querySelectorAll<HTMLElement>(`.${STICKY_COMPOSER_AGENT_PILL_CLASS}`))
        .filter(pill => hasStickyComposerAnchorBox(pill));
    return pills.find(pill => pill.getAttribute('aria-expanded') === 'true')
        ?? pills.sort((left, right) => right.getBoundingClientRect().top - left.getBoundingClientRect().top)[0];
}

export function positionStickyComposerPopover(
    popover: HTMLElement,
    anchor: HTMLElement,
    align: StickyComposerPopoverAlign = 'start',
    minimumWidth = 280,
): void {
    // A popover may ask for a wider inset from the viewport edges through `data-viewport-inset`.
    const margin = Number(popover.dataset.viewportInset) || 8;
    const gap = 6;
    const anchorRect = anchor.getBoundingClientRect();
    const viewport = getStickyComposerViewportBounds();
    const popoverWidth = Math.max(popover.offsetWidth, minimumWidth);
    const popoverHeight = popover.offsetHeight;
    if (popover.dataset.placement === 'above-start') {
        // An anchor that left the page (or has no box yet) reports an empty rect at 0,0: placing against it pins the
        // popover to the top-left corner. Keep the last placement until a live anchor is measured again.
        if (!hasStickyComposerAnchorBox(anchor)) {
            return;
        }
        // Opens upward with its left edge on the anchor's left edge, kept 16px inside the viewport.
        const edge = 16;
        // On mobile the picker takes the composer's own box: its width, opening over the box rather than the pill.
        const composerBox = popover.dataset.placementBox === 'composer'
            ? anchor.closest(STICKY_COMPOSER_BOX_SELECTOR)?.getBoundingClientRect()
            : undefined;
        const box = composerBox && composerBox.width > 0 ? composerBox : undefined;
        const width = box ? Math.min(box.width, viewport.right - viewport.left - 2 * edge) : popoverWidth;
        if (box) {
            popover.style.setProperty('--qaap-popover-box-width', `${width}px`);
        } else {
            popover.style.removeProperty('--qaap-popover-box-width');
        }
        // Bottom edge 8px above the box (or the pill); the height follows the content, the list scrolls past the cap.
        const aboveTop = (box ? box.top : anchorRect.top) - 8 - popoverHeight;
        popover.style.top = `${Math.max(viewport.top + edge, aboveTop)}px`;
        const maxLeft = viewport.right - width - edge;
        popover.style.left = `${Math.max(viewport.left + edge, Math.min(box ? box.left : anchorRect.left, maxLeft))}px`;
        return;
    }
    let top = anchorRect.bottom + gap;
    const minTop = viewport.top + margin;
    const maxBottom = viewport.bottom - margin;
    if (top + popoverHeight > maxBottom) {
        const aboveTop = anchorRect.top - gap - popoverHeight;
        top = aboveTop >= minTop ? aboveTop : Math.max(minTop, maxBottom - popoverHeight);
    }
    const viewportWidth = viewport.right - viewport.left;
    let left = align === 'center'
        ? viewport.left + (viewportWidth - popoverWidth) / 2
        : align === 'end'
            ? anchorRect.right - popoverWidth
            : anchorRect.left;
    left = Math.max(viewport.left + margin, Math.min(left, viewport.right - popoverWidth - margin));
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
}

export function scheduleStickyComposerPopoverPosition(
    popover: HTMLElement,
    anchor: HTMLElement,
    align: StickyComposerPopoverAlign = 'start',
): void {
    window.requestAnimationFrame(() => positionStickyComposerPopover(popover, anchor, align));
}

function resolveStickyComposerPopoverLayoutHost(anchor: HTMLElement): HTMLElement | undefined {
    const host = anchor.closest('.qaap-preview-annotation-popover')
        ?? anchor.closest('.theia-mobile-projects')
        ?? anchor.closest('.theia-mobile-agent-transcript-root')
        ?? anchor.closest('#theia-app-shell');
    return host instanceof HTMLElement ? host : undefined;
}

/** The anchor shared by the positioning and dismissal handlers of one popover; follows the composer's re-renders. */
export interface StickyComposerLiveAnchor {
    current: HTMLElement;
}

/**
 * Re-points the holder at the visible composer pill when the held one was replaced by a re-render, moving the
 * expanded marker with it. Returns the (possibly new) current anchor.
 */
export function refreshStickyComposerLiveAnchor(holder: StickyComposerLiveAnchor): HTMLElement {
    const anchor = holder.current;
    if (!hasStickyComposerAnchorBox(anchor) && anchor.classList.contains(STICKY_COMPOSER_AGENT_PILL_CLASS)) {
        const live = resolveLiveStickyComposerAnchor(anchor);
        if (live && live !== anchor) {
            markStickyComposerPopoverAnchor(anchor, false);
            holder.current = live;
            markStickyComposerPopoverAnchor(live, true);
        }
    }
    return holder.current;
}

export function wireStickyComposerPopoverPosition(
    popover: HTMLElement,
    initialAnchor: HTMLElement,
    options: StickyComposerPopoverPositionOptions = {},
): () => void {
    // The composer repaints while a popover is open: a pill that was replaced is looked up again, never measured empty.
    const holder: StickyComposerLiveAnchor = options.liveAnchor ?? { current: initialAnchor };
    let anchor = holder.current;
    const controller = new AbortController();
    const { signal } = controller;
    const align = options.align ?? 'start';
    const minimumWidth = options.minimumWidth ?? 280;
    let animationFrame = 0;
    let followupFrame = 0;
    let resizeObserver: ResizeObserver | undefined;
    let layoutObserver: MutationObserver | undefined;

    const position = (): void => {
        const refreshed = refreshStickyComposerLiveAnchor(holder);
        if (refreshed !== anchor) {
            anchor = refreshed;
            resizeObserver?.observe(anchor);
        }
        const anchorRect = anchor.getBoundingClientRect();
        if (!anchor.isConnected || anchorRect.width <= 0 || anchorRect.height <= 0) {
            // Popover content height changes (e.g. agent-picker skeleton) can briefly report a
            // zero-size anchor rect; retry once before dismissing.
            window.requestAnimationFrame(() => {
                if (!anchor.isConnected) {
                    options.onAnchorUnavailable?.();
                    return;
                }
                const retryRect = anchor.getBoundingClientRect();
                if (retryRect.width <= 0 || retryRect.height <= 0) {
                    options.onAnchorUnavailable?.();
                    return;
                }
                positionStickyComposerPopover(popover, anchor, align, minimumWidth);
            });
            return;
        }
        positionStickyComposerPopover(popover, anchor, align, minimumWidth);
    };
    const schedulePosition = (): void => {
        if (animationFrame) {
            return;
        }
        animationFrame = window.requestAnimationFrame(() => {
            animationFrame = 0;
            followupFrame = window.requestAnimationFrame(() => {
                followupFrame = 0;
                position();
            });
        });
    };

    window.addEventListener('resize', schedulePosition, { signal });
    window.addEventListener('orientationchange', schedulePosition, { signal });
    window.addEventListener('scroll', schedulePosition, { capture: true, signal });
    window.addEventListener(QAAP_MOBILE_VIEWPORT_INSET_CHANGE_EVENT, schedulePosition, { signal });
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener('resize', schedulePosition, { signal });
    visualViewport?.addEventListener('scroll', schedulePosition, { signal });
    const virtualKeyboard = (navigator as Navigator & {
        readonly virtualKeyboard?: EventTarget;
    }).virtualKeyboard;
    virtualKeyboard?.addEventListener('geometrychange', schedulePosition, { signal });

    if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(schedulePosition);
        resizeObserver.observe(anchor);
        resizeObserver.observe(popover);
        const composer = anchor.closest('.theia-mobile-projects-sticky-composer');
        if (composer) {
            resizeObserver.observe(composer);
        }
        const layoutHost = resolveStickyComposerPopoverLayoutHost(anchor);
        if (layoutHost) {
            resizeObserver.observe(layoutHost);
        }
    }

    if (typeof MutationObserver !== 'undefined') {
        layoutObserver = new MutationObserver(schedulePosition);
        layoutObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['class'],
        });
        const layoutHost = resolveStickyComposerPopoverLayoutHost(anchor);
        if (layoutHost) {
            layoutObserver.observe(layoutHost, {
                attributes: true,
                attributeFilter: ['class', 'style'],
            });
        }
        if (document.documentElement !== layoutHost) {
            layoutObserver.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['class', 'style'],
            });
        }
    }

    schedulePosition();
    return () => {
        controller.abort();
        resizeObserver?.disconnect();
        layoutObserver?.disconnect();
        if (animationFrame) {
            window.cancelAnimationFrame(animationFrame);
        }
        if (followupFrame) {
            window.cancelAnimationFrame(followupFrame);
        }
    };
}

export function wireStickyComposerPopoverDismiss(
    popover: HTMLElement,
    anchor: HTMLElement,
    onClose: () => void,
    align: StickyComposerPopoverAlign = 'start',
): () => void {
    const controller = new AbortController();
    const { signal } = controller;
    // One live anchor for positioning and dismissal: a re-rendered pill must not read as an "outside" target.
    const liveAnchor: StickyComposerLiveAnchor = { current: anchor };
    const onPointerDown = (event: PointerEvent): void => {
        const target = event.target as Node | null;
        const currentAnchor = refreshStickyComposerLiveAnchor(liveAnchor);
        if (target && (popover.contains(target) || currentAnchor.contains(target))) {
            return;
        }
        // Floating sub-menus (e.g. the branch kebab menu) are appended to
        // document.body for fixed positioning, so they are NOT DOM children of
        // the popover. Treat clicks inside any open floating menu as inside
        // the popover so the sub-menu's own click handler can run the selected
        // action instead of the popover dismissing first and tearing down the
        // sub-menu before `click` reaches the menu item.
        if (target && target instanceof Element && target.closest('.theia-mod-open.theia-mod-floating[role="menu"]')) {
            return;
        }
        onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            refreshStickyComposerLiveAnchor(liveAnchor).focus();
        }
    };
    document.addEventListener('pointerdown', onPointerDown, { capture: true, signal });
    document.addEventListener('keydown', onKeyDown, { capture: true, signal });
    const minimumWidth = popover.classList.contains('theia-mod-model-capability') ? 260 : 280;
    const stopPositioning = wireStickyComposerPopoverPosition(popover, anchor, {
        align,
        minimumWidth,
        liveAnchor,
        onAnchorUnavailable: onClose,
    });
    return () => {
        controller.abort();
        stopPositioning();
    };
}

export function markStickyComposerPopoverAnchor(anchor: HTMLElement, open: boolean): void {
    anchor.setAttribute('aria-expanded', open ? 'true' : 'false');
    anchor.classList.toggle('theia-mod-active', open);
}

export function mountStickyComposerSheetPopover(
    panel: HTMLElement,
    options: {
        readonly anchor: HTMLElement;
        readonly onClose: () => void;
        readonly align?: StickyComposerPopoverAlign;
        readonly transcriptOverlay?: boolean;
        readonly modifierClasses?: readonly string[];
    },
): { readonly root: HTMLElement; readonly cleanup: () => void } {
    const popover = document.createElement('div');
    popover.className = options.transcriptOverlay
        ? 'qaap-sticky-composer-sheet-popover theia-mod-transcript-overlay'
        : 'qaap-sticky-composer-sheet-popover';
    for (const modifierClass of options.modifierClasses ?? []) {
        popover.classList.add(modifierClass);
        panel.classList.add(modifierClass);
    }
    if (isStickyComposerAnnotationPopoverAnchor(options.anchor)) {
        popover.classList.add('theia-mod-annotation-anchor');
        panel.classList.add('theia-mod-annotation-anchor');
    }
    popover.setAttribute('role', 'dialog');
    popover.append(panel);
    markStickyComposerPopoverAnchor(options.anchor, true);
    const align = options.align ?? 'start';
    const cleanup = wireStickyComposerPopoverDismiss(popover, options.anchor, options.onClose, align);
    return { root: popover, cleanup };
}

/**
 * Pin a bottom sheet to the visual viewport so Android “resize” keyboards and
 * iOS overlay keyboards do not double-count `--theia-mobile-keyboard-inset`
 * against an already-shrunk layout viewport.
 */
export function positionStickyComposerBottomSheet(sheet: HTMLElement): void {
    // The window of the sheet's own document, never the global: a positioning frame can still fire after the sheet
    // left the page (or, in tests, after the DOM globals were torn down), and reading a missing `window` threw there.
    const view = sheet.ownerDocument?.defaultView;
    if (!view || !sheet.isConnected) {
        return;
    }
    const viewport = view.visualViewport;
    if (!viewport) {
        clearStickyComposerBottomSheetViewportStyles(sheet);
        return;
    }
    sheet.classList.add('theia-mod-visual-viewport');
    sheet.style.top = `${viewport.offsetTop}px`;
    sheet.style.left = `${viewport.offsetLeft}px`;
    sheet.style.width = `${viewport.width}px`;
    sheet.style.height = `${viewport.height}px`;
    sheet.style.right = 'auto';
    sheet.style.bottom = 'auto';
}

function clearStickyComposerBottomSheetViewportStyles(sheet: HTMLElement): void {
    sheet.classList.remove('theia-mod-visual-viewport');
    sheet.style.removeProperty('top');
    sheet.style.removeProperty('left');
    sheet.style.removeProperty('width');
    sheet.style.removeProperty('height');
    sheet.style.removeProperty('right');
    sheet.style.removeProperty('bottom');
}

export function wireStickyComposerBottomSheetViewport(sheet: HTMLElement): () => void {
    const controller = new AbortController();
    const { signal } = controller;
    let animationFrame = 0;
    let followupFrame = 0;

    const position = (): void => {
        positionStickyComposerBottomSheet(sheet);
    };
    const schedulePosition = (): void => {
        if (animationFrame) {
            return;
        }
        animationFrame = window.requestAnimationFrame(() => {
            animationFrame = 0;
            followupFrame = window.requestAnimationFrame(() => {
                followupFrame = 0;
                position();
            });
        });
    };

    window.addEventListener('resize', schedulePosition, { signal });
    window.addEventListener('orientationchange', schedulePosition, { signal });
    window.addEventListener(QAAP_MOBILE_VIEWPORT_INSET_CHANGE_EVENT, schedulePosition, { signal });
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener('resize', schedulePosition, { signal });
    visualViewport?.addEventListener('scroll', schedulePosition, { signal });
    const virtualKeyboard = (navigator as Navigator & {
        readonly virtualKeyboard?: EventTarget;
    }).virtualKeyboard;
    virtualKeyboard?.addEventListener('geometrychange', schedulePosition, { signal });

    schedulePosition();
    return () => {
        controller.abort();
        if (animationFrame) {
            window.cancelAnimationFrame(animationFrame);
            animationFrame = 0;
        }
        if (followupFrame) {
            window.cancelAnimationFrame(followupFrame);
            followupFrame = 0;
        }
        clearStickyComposerBottomSheetViewportStyles(sheet);
    };
}

export function mountStickyComposerBottomSheet(
    panel: HTMLElement,
    options: {
        readonly sheetClassName: string;
        readonly onClose: () => void;
    },
): HTMLElement {
    const sheet = document.createElement('div');
    sheet.className = options.sheetClassName;
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    const backdrop = document.createElement('div');
    backdrop.className = 'theia-mobile-sticky-composer-sheet-backdrop';
    backdrop.addEventListener('click', options.onClose);
    sheet.append(backdrop, panel);
    const stopViewport = wireStickyComposerBottomSheetViewport(sheet);
    // Escape closes the sheet like the popover variant does; the listener ends with the sheet.
    const escape = new AbortController();
    document.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || !sheet.isConnected) {
            if (!sheet.isConnected) {
                escape.abort();
            }
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        options.onClose();
    }, { capture: true, signal: escape.signal });
    const removeSheet = sheet.remove.bind(sheet);
    sheet.remove = (): void => {
        stopViewport();
        escape.abort();
        removeSheet();
    };
    return sheet;
}
