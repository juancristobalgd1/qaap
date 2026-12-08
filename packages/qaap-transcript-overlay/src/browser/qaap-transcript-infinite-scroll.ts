// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, nls } from '@theia/core/lib/common';
import { getTranscriptScrollController } from './qaap-transcript-scroll-controller';

export const TRANSCRIPT_INFINITE_SCROLL_ROOT_CLASS = 'theia-mobile-agent-transcript-older-loader';
export const TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS = 'theia-mobile-agent-transcript-older-loader-btn';
export const TRANSCRIPT_INFINITE_SCROLL_STATUS_CLASS = 'theia-mobile-agent-transcript-older-loader-status';
/** Distance from the top edge (px) at which scrolling upward pre-fetches the next older chunk. */
export const TRANSCRIPT_INFINITE_SCROLL_TRIGGER_PX = 360;
/** Root margin for IntersectionObserver so the older block starts loading before reaching top. */
const TRANSCRIPT_INFINITE_SCROLL_ROOT_MARGIN = '420px 0px 0px 0px';

export interface TranscriptOlderLoaderState {
    readonly hasOlderMessages: boolean;
    readonly loading: boolean;
    readonly remainingCount?: number;
    readonly error?: string;
}

export interface TranscriptInfiniteScrollOptions {
    /** Returns whether more older messages exist for the currently mounted conversation. */
    readonly hasOlderMessages: () => boolean;
    /** Returns true while an older-page fetch is already running. */
    readonly isLoading: () => boolean;
    /** Triggers fetching and prepending the next older chunk of messages. */
    readonly onLoadOlder: () => Promise<void> | void;
    /** Distance from top (px) that triggers automatic upward loading. */
    readonly triggerTopPx?: number;
}

/**
 * Builds the top-of-transcript sentinel & manual fallback control for upward infinite scroll.
 */
export function createTranscriptOlderMessagesLoaderElement(
    state: TranscriptOlderLoaderState,
    onRequestLoad: () => void,
): HTMLElement {
    const root = document.createElement('div');
    root.className = TRANSCRIPT_INFINITE_SCROLL_ROOT_CLASS;
    root.dataset.qaapOlderLoader = state.loading ? 'loading' : state.error ? 'error' : 'idle';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    if (state.loading) {
        root.classList.add('theia-mod-loading');
        const spinner = document.createElement('span');
        spinner.className = 'codicon codicon-loading codicon-modifier-spin';
        spinner.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = TRANSCRIPT_INFINITE_SCROLL_STATUS_CLASS;
        label.textContent = nls.localize(
            'qaap/transcript/loadingEarlierMessages',
            'Loading earlier messages…',
        );
        root.append(spinner, label);
        return root;
    }

    if (state.error) {
        root.classList.add('theia-mod-error');
        const label = document.createElement('span');
        label.className = TRANSCRIPT_INFINITE_SCROLL_STATUS_CLASS;
        label.textContent = nls.localize(
            'qaap/transcript/loadEarlierFailed',
            'Could not load earlier messages.',
        );
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS;
        retryBtn.textContent = nls.localize('qaap/transcript/retryLoadEarlier', 'Retry');
        retryBtn.addEventListener('click', () => onRequestLoad());
        root.append(label, retryBtn);
        return root;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS;
    button.textContent = typeof state.remainingCount === 'number' && state.remainingCount > 0
        ? nls.localize(
            'qaap/transcript/loadEarlierMessagesCount',
            'Load earlier messages ({0})',
            state.remainingCount,
        )
        : nls.localize('qaap/transcript/loadEarlierMessages', 'Load earlier messages');
    button.addEventListener('click', () => onRequestLoad());
    root.append(button);
    return root;
}

/**
 * Observes upward scrolling near the top of a transcript scroller and automatically invokes
 * {@link TranscriptInfiniteScrollOptions.onLoadOlder} to fetch the next older chunk.
 *
 * Uses both an {@link IntersectionObserver} on the top sentinel (with generous top rootMargin)
 * and a passive `scroll` + upward `wheel` fallback so infinite scroll works reliably across
 * virtualized, non-virtualized, desktop, and touch viewports.
 */
export function attachTranscriptInfiniteScroll(
    scroller: HTMLElement,
    options: TranscriptInfiniteScrollOptions,
): Disposable {
    const triggerTopPx = options.triggerTopPx ?? TRANSCRIPT_INFINITE_SCROLL_TRIGGER_PX;
    let disposed = false;
    let lastScrollTop = scroller.scrollTop;
    let inFlight = false;
    let cooldownUntil = 0;
    let rafId = 0;
    let intersectionObserver: IntersectionObserver | undefined;
    let observedSentinel: Element | undefined;

    const canTrigger = (): boolean => {
        if (disposed || inFlight || options.isLoading() || !options.hasOlderMessages()) {
            return false;
        }
        if (Date.now() < cooldownUntil) {
            return false;
        }
        const phase = getTranscriptScrollController(scroller)?.phase;
        if (phase === 'restoring' || phase === 'positioning-turn') {
            return false;
        }
        return true;
    };

    const triggerLoad = (): void => {
        if (!canTrigger()) {
            return;
        }
        inFlight = true;
        Promise.resolve(options.onLoadOlder())
            .catch(() => {
                cooldownUntil = Date.now() + 1500;
            })
            .finally(() => {
                inFlight = false;
            });
    };

    const syncSentinelObservation = (): void => {
        if (disposed || !intersectionObserver) {
            return;
        }
        const sentinel = scroller.querySelector(`.${TRANSCRIPT_INFINITE_SCROLL_ROOT_CLASS}`);
        if (sentinel === observedSentinel) {
            return;
        }
        if (observedSentinel) {
            intersectionObserver.unobserve(observedSentinel);
            observedSentinel = undefined;
        }
        if (sentinel) {
            intersectionObserver.observe(sentinel);
            observedSentinel = sentinel;
        }
    };

    const checkNearTop = (forceUpward = false): void => {
        if (disposed) {
            return;
        }
        const currentTop = scroller.scrollTop;
        const movedUp = currentTop < lastScrollTop;
        lastScrollTop = currentTop;
        syncSentinelObservation();
        if (!canTrigger()) {
            return;
        }
        // Only auto-trigger when scrolling upward into the top zone (or an upward wheel gesture
        // when already at the top edge), so opening a thread never spuriously fetches older pages.
        if (currentTop <= triggerTopPx && (movedUp || forceUpward)) {
            triggerLoad();
        }
    };

    const onScroll = (): void => {
        if (disposed || rafId) {
            return;
        }
        if (typeof requestAnimationFrame !== 'function') {
            checkNearTop();
            return;
        }
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            checkNearTop();
        });
    };

    const onWheel = (event: WheelEvent): void => {
        if (event.deltaY < 0 && scroller.scrollTop <= triggerTopPx) {
            checkNearTop(true);
        }
    };

    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: true });

    if (typeof IntersectionObserver !== 'undefined') {
        intersectionObserver = new IntersectionObserver(entries => {
            if (disposed) {
                return;
            }
            for (const entry of entries) {
                if (entry.isIntersecting && scroller.scrollTop <= triggerTopPx + 120) {
                    const phase = getTranscriptScrollController(scroller)?.phase;
                    // Avoid firing on initial mount while the list is still positioning at the tail.
                    if (phase === 'restoring' || phase === 'positioning-turn') {
                        return;
                    }
                    if (scroller.scrollTop <= lastScrollTop) {
                        triggerLoad();
                    }
                }
            }
        }, {
            root: scroller,
            rootMargin: TRANSCRIPT_INFINITE_SCROLL_ROOT_MARGIN,
            threshold: 0,
        });
        syncSentinelObservation();
    }

    return Disposable.create(() => {
        disposed = true;
        if (rafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
            rafId = 0;
        }
        scroller.removeEventListener('scroll', onScroll);
        scroller.removeEventListener('wheel', onWheel);
        intersectionObserver?.disconnect();
        intersectionObserver = undefined;
        observedSentinel = undefined;
    });
}
