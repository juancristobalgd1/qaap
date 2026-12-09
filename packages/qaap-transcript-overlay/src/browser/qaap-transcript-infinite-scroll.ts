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
/** How often a load held back by the scroll controller's positioning phase is re-checked. */
export const TRANSCRIPT_INFINITE_SCROLL_PHASE_RETRY_MS = 250;
/**
 * How long a load the reader asked for (scrolled up into the top zone) waits on a positioning phase before going
 * ahead anyway. The guard only keeps the initial tail positioning from fetching; a phase that never settles (seen in
 * prod after a new-tab open) must not leave the reader stuck at the top with nothing loading.
 */
export const TRANSCRIPT_INFINITE_SCROLL_STUCK_PHASE_MS = 2000;
/** First cooldown after a failed page; doubles with each consecutive failure up to the max. */
export const TRANSCRIPT_INFINITE_SCROLL_FAILURE_BACKOFF_MS = 1500;
export const TRANSCRIPT_INFINITE_SCROLL_FAILURE_BACKOFF_MAX_MS = 60_000;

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
    /**
     * Whether the last older-page fetch failed (the loader shows Retry). A loader that records its failure and
     * resolves normally reports it here; a rejected {@link onLoadOlder} counts as a failure too.
     */
    readonly hasLoadError?: () => boolean;
    /** Distance from top (px) that triggers automatic upward loading. */
    readonly triggerTopPx?: number;
    /** See {@link TRANSCRIPT_INFINITE_SCROLL_PHASE_RETRY_MS}; overridable for specs. */
    readonly phaseRetryMs?: number;
    /** See {@link TRANSCRIPT_INFINITE_SCROLL_STUCK_PHASE_MS}; overridable for specs. */
    readonly stuckPhaseMs?: number;
    /** See {@link TRANSCRIPT_INFINITE_SCROLL_FAILURE_BACKOFF_MS}; overridable for specs. */
    readonly failureBackoffMs?: number;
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
 *
 * A load asked for while the scroll controller is still positioning (`restoring` / `positioning-turn`) is not
 * dropped: it is re-checked until the phase settles (or goes ahead after {@link TRANSCRIPT_INFINITE_SCROLL_STUCK_PHASE_MS}
 * if it never does) while the reader stays in the top zone. Content that does not fill the viewport while older
 * messages exist loads them too, since there is nothing to scroll.
 *
 * After a failed page the automatic loads (viewport filling, the held-back retry) stop until the reader presses
 * Retry; an upward scroll into the top zone may try again once an exponential backoff has passed.
 */
export function attachTranscriptInfiniteScroll(
    scroller: HTMLElement,
    options: TranscriptInfiniteScrollOptions,
): Disposable {
    const triggerTopPx = options.triggerTopPx ?? TRANSCRIPT_INFINITE_SCROLL_TRIGGER_PX;
    const phaseRetryMs = options.phaseRetryMs ?? TRANSCRIPT_INFINITE_SCROLL_PHASE_RETRY_MS;
    const stuckPhaseMs = options.stuckPhaseMs ?? TRANSCRIPT_INFINITE_SCROLL_STUCK_PHASE_MS;
    const failureBackoffMs = options.failureBackoffMs ?? TRANSCRIPT_INFINITE_SCROLL_FAILURE_BACKOFF_MS;
    const hasLoadError = (): boolean => options.hasLoadError?.() ?? false;
    /** Consecutive failed pages (drives the backoff); reset by a page that loads. */
    let consecutiveFailures = 0;
    /** Automatic loads stay off after a failure until an explicit Retry or a page that loads. */
    let autoLoadSuspended = false;
    let retryWatchTimer: number | undefined;
    const view = scroller.ownerDocument.defaultView ?? window;
    let disposed = false;
    /** A load the reader asked for (or an underfilled viewport needs) waits on the positioning phase. */
    let phaseRetryTimer: number | undefined;
    let phaseBlockedSince = 0;
    let phaseSkipLogged = false;
    let underflowTimer: number | undefined;
    let lastScrollTop = scroller.scrollTop;
    let inFlight = false;
    let cooldownUntil = 0;
    let rafId = 0;
    let intersectionObserver: IntersectionObserver | undefined;
    let observedSentinel: Element | undefined;

    const loaderIdle = (): boolean => !disposed && !inFlight && !options.isLoading() && options.hasOlderMessages()
        && Date.now() >= cooldownUntil;

    const positioningPhase = (): string | undefined => {
        const phase = getTranscriptScrollController(scroller)?.phase;
        return phase === 'restoring' || phase === 'positioning-turn' ? phase : undefined;
    };

    const canTrigger = (): boolean => loaderIdle() && !positioningPhase();

    /** Nothing to scroll: the rendered messages do not fill the viewport. */
    const contentUnderflows = (): boolean => scroller.clientHeight > 0 && scroller.scrollHeight <= scroller.clientHeight + 1;

    /** The reader is still where a load makes sense: in the top zone, or the content does not fill the viewport. */
    const stillWantsLoad = (): boolean => scroller.scrollTop <= triggerTopPx || contentUnderflows();

    const clearPhaseRetry = (): void => {
        if (phaseRetryTimer !== undefined) {
            view.clearTimeout(phaseRetryTimer);
            phaseRetryTimer = undefined;
        }
        phaseBlockedSince = 0;
    };

    /** A page failed: back off, and stop the automatic loads until Retry. */
    const recordFailure = (): void => {
        consecutiveFailures++;
        autoLoadSuspended = true;
        cooldownUntil = Date.now() + Math.min(
            failureBackoffMs * 2 ** (consecutiveFailures - 1),
            TRANSCRIPT_INFINITE_SCROLL_FAILURE_BACKOFF_MAX_MS,
        );
        clearPhaseRetry();
    };

    const recordSuccess = (): void => {
        consecutiveFailures = 0;
        autoLoadSuspended = false;
        scheduleUnderflowCheck();
    };

    const startLoad = (): void => {
        clearPhaseRetry();
        inFlight = true;
        let rejected = false;
        Promise.resolve(options.onLoadOlder())
            .catch(() => {
                rejected = true;
            })
            .finally(() => {
                inFlight = false;
                if (disposed) {
                    return;
                }
                if (rejected || hasLoadError()) {
                    recordFailure();
                } else {
                    recordSuccess();
                }
            });
    };

    /**
     * Loads now, or, when only the positioning phase is in the way, re-checks until it settles (or has been stuck for
     * {@link stuckPhaseMs}) as long as the reader is still in the top zone.
     */
    const triggerLoad = (automatic = false): void => {
        if (!loaderIdle() || (automatic && (autoLoadSuspended || hasLoadError()))) {
            return;
        }
        const phase = positioningPhase();
        if (!phase) {
            startLoad();
            return;
        }
        const now = Date.now();
        if (!phaseBlockedSince) {
            phaseBlockedSince = now;
        }
        if (!phaseSkipLogged) {
            phaseSkipLogged = true;
            console.debug(`[qaap-transcript] older-messages load held back: scroll phase is '${phase}'; retrying until it settles`);
        }
        if (now - phaseBlockedSince >= stuckPhaseMs) {
            console.debug(`[qaap-transcript] scroll phase '${phase}' did not settle in ${stuckPhaseMs} ms; loading older messages anyway`);
            startLoad();
            return;
        }
        if (phaseRetryTimer === undefined) {
            phaseRetryTimer = view.setTimeout(() => {
                phaseRetryTimer = undefined;
                if (disposed || !stillWantsLoad()) {
                    phaseBlockedSince = 0;
                    return;
                }
                triggerLoad(automatic);
            }, phaseRetryMs);
        }
    };

    /** Fills a viewport the content does not overflow, once the DOM had a chance to lay out. */
    const scheduleUnderflowCheck = (): void => {
        if (disposed || underflowTimer !== undefined) {
            return;
        }
        underflowTimer = view.setTimeout(() => {
            underflowTimer = undefined;
            if (!disposed && contentUnderflows()) {
                triggerLoad(true);
            }
        }, 0);
    };

    /**
     * The loader's Retry (or load) button runs the fetch itself: resume the automatic loads, and once that fetch
     * settles either fill the viewport again or, if it failed too, back off.
     */
    const onLoaderButtonClick = (event: MouseEvent): void => {
        const target = event.target as Element | null;
        if (disposed || !target?.closest?.(`.${TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS}`)) {
            return;
        }
        autoLoadSuspended = false;
        cooldownUntil = 0;
        if (retryWatchTimer !== undefined) {
            view.clearTimeout(retryWatchTimer);
        }
        const watch = (): void => {
            retryWatchTimer = undefined;
            if (disposed) {
                return;
            }
            if (options.isLoading()) {
                retryWatchTimer = view.setTimeout(watch, phaseRetryMs);
                return;
            }
            if (hasLoadError()) {
                recordFailure();
            } else {
                recordSuccess();
            }
        };
        retryWatchTimer = view.setTimeout(watch, 0);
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
        if (!loaderIdle()) {
            return;
        }
        // Only auto-trigger when scrolling upward into the top zone (or an upward wheel gesture
        // when already at the top edge), so opening a thread never spuriously fetches older pages.
        // While the controller is still positioning, triggerLoad waits for it instead of dropping the request.
        if (currentTop <= triggerTopPx && (movedUp || forceUpward)) {
            triggerLoad();
        } else if (currentTop > triggerTopPx && phaseRetryTimer !== undefined) {
            // The reader left the top zone: the held-back load is no longer wanted.
            clearPhaseRetry();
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
    scroller.addEventListener('click', onLoaderButtonClick, true);

    if (typeof IntersectionObserver !== 'undefined') {
        intersectionObserver = new IntersectionObserver(entries => {
            if (disposed) {
                return;
            }
            for (const entry of entries) {
                if (entry.isIntersecting && scroller.scrollTop <= triggerTopPx + 120) {
                    // Avoid firing on initial mount while the list is still positioning at the tail.
                    if (positioningPhase()) {
                        return;
                    }
                    if (scroller.scrollTop <= lastScrollTop && canTrigger()) {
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
    scheduleUnderflowCheck();

    return Disposable.create(() => {
        disposed = true;
        clearPhaseRetry();
        if (retryWatchTimer !== undefined) {
            view.clearTimeout(retryWatchTimer);
            retryWatchTimer = undefined;
        }
        scroller.removeEventListener('click', onLoaderButtonClick, true);
        if (underflowTimer !== undefined) {
            view.clearTimeout(underflowTimer);
            underflowTimer = undefined;
        }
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
