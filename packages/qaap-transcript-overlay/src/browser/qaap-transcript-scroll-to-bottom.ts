// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, nls } from '@theia/core/lib/common';
import {
    resolveTranscriptNearBottomThresholdPx,
    shouldShowTranscriptScrollToBottomState,
    type TranscriptScrollToBottomState,
} from '../common/qaap-transcript-scroll-to-bottom';
import {
    findTranscriptStreamingAgentRow,
    resolveTranscriptActiveStepScrollTarget,
    resolveTranscriptScrollFabMode,
    type TranscriptScrollFabMode,
} from '../common/qaap-transcript-active-step';
import { resolveScrollBehavior, scrollElementToEnd } from '../common/qaap-prefers-reduced-motion';
import { clearTranscriptUserScrollIntent } from './qaap-transcript-scroll-intent';
import { ensureTranscriptScrollController } from './qaap-transcript-scroll-controller';

export const TRANSCRIPT_SCROLL_TO_BOTTOM_BUTTON_CLASS = 'theia-mobile-agent-transcript-scroll-to-bottom';
export const TRANSCRIPT_SCROLL_TO_BOTTOM_ACTIVE_STEP_CLASS = 'theia-mod-active-step';
export const TRANSCRIPT_SCROLL_TO_BOTTOM_MOUNT_CLASS = 'theia-mod-transcript-scroll-to-bottom-mount';
export const TRANSCRIPT_SCROLL_TO_BOTTOM_VISIBLE_CLASS = 'theia-mod-visible';

const SCROLL_BUTTON_GRACE_PERIOD_MS = 100;

function resolveTranscriptScroller(mountHost: HTMLElement): HTMLElement | undefined {
    const list = mountHost.querySelector<HTMLElement>(':scope > .theia-mobile-agent-transcript');
    if (list) {
        return list;
    }
    if (mountHost.classList.contains('theia-mobile-agent-transcript')) {
        return mountHost;
    }
    return undefined;
}

const TRANSCRIPT_CONVERSATION_MESSAGE_SELECTOR = [
    '.theia-mobile-agent-transcript-msg.theia-mod-user',
    '.theia-mobile-agent-transcript-msg.theia-mod-agent:not(.theia-mobile-agent-activity)',
    '.theia-transcript-virtual-window > .theia-mobile-agent-transcript-msg.theia-mod-user',
    '.theia-transcript-virtual-window > .theia-mobile-agent-transcript-msg.theia-mod-agent:not(.theia-mobile-agent-activity)',
].join(', ');

/**
 * Near-bottom clearance inside the transcript scroller.
 * Sticky composer / Working pill live in a flex sibling below the mount — not overlaid
 * inside it — so full `--theia-mobile-projects-fab-lift` must not inflate this band
 * (that hid the FAB while the viewport was still mid-content).
 */
function readComposerLiftPx(_mountHost: HTMLElement): number {
    return 0;
}

/**
 * Scroll to the transcript tail; re-apply after layout settles (streaming / smooth scroll).
 *
 * The follow-up snaps are deferred (rAF, `scrollend`, and a timeout that lands ~480ms later),
 * so by the time they run the reader may already have scrolled away. Firing them
 * unconditionally drags the viewport back to the tail — a jump the reader did not ask for, up
 * to the full height of the transcript, triggered by nothing more than scrolling shortly after
 * a jump-to-latest. Each snap therefore re-checks that the reader is still following; any user
 * gesture detaches the controller and silently cancels the rest.
 */
function scrollTranscriptToEnd(scroller: HTMLElement): void {
    const scrollController = ensureTranscriptScrollController(scroller);
    const behavior = resolveScrollBehavior('smooth');
    scrollElementToEnd(scroller, behavior);
    const snapToEnd = (): void => {
        if (!scrollController.shouldFollowTail()) {
            return;
        }
        scrollElementToEnd(scroller, 'auto');
    };
    if ('onscrollend' in scroller) {
        scroller.addEventListener('scrollend', snapToEnd, { once: true });
    }
    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(snapToEnd);
        });
    }
    window.setTimeout(snapToEnd, 480);
}

/** Scroll a live timeline step into the transcript viewport without jumping to the answer tail. */
function scrollTranscriptElementIntoView(scroller: HTMLElement, target: HTMLElement): void {
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const topInset = Math.max(18, Math.round(scroller.clientHeight * 0.18));
    const nextTop = Math.max(
        0,
        scroller.scrollTop + targetRect.top - scrollerRect.top - topInset,
    );
    scroller.scrollTo({
        top: Math.min(nextTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight)),
        behavior: resolveScrollBehavior('smooth'),
    });
}

function readTranscriptScrollToBottomState(scroller: HTMLElement, mountHost: HTMLElement): TranscriptScrollToBottomState {
    const hasConversationMessages = scroller.querySelector(TRANSCRIPT_CONVERSATION_MESSAGE_SELECTOR) !== null;
    const emptyChat = scroller.classList.contains('theia-mod-empty-chat')
        || scroller.querySelector('.theia-mobile-agent-transcript-empty') !== null
        || !hasConversationMessages;
    const style = getComputedStyle(scroller);
    const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
    const scrollPaddingBottom = Number.parseFloat(style.scrollPaddingBottom) || 0;
    return {
        emptyChat,
        hasConversationMessages,
        scrollTop: scroller.scrollTop,
        clientHeight: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
        nearBottomThresholdPx: resolveTranscriptNearBottomThresholdPx(
            paddingBottom,
            scrollPaddingBottom,
            readComposerLiftPx(mountHost),
        ),
    };
}

/**
 * Floating glass scroll-to-bottom control for mobile transcript chat hosts.
 * Mounts on `.theia-mobile-agent-transcript-real-chat`; listens on the inner list scroller.
 */
export function attachTranscriptScrollToBottomButton(mountHost: HTMLElement): Disposable {
    mountHost.classList.add(TRANSCRIPT_SCROLL_TO_BOTTOM_MOUNT_CLASS);
    mountHost.querySelector(`.${TRANSCRIPT_SCROLL_TO_BOTTOM_BUTTON_CLASS}`)?.remove();

    const button = document.createElement('button');
    button.type = 'button';
    button.className = `${TRANSCRIPT_SCROLL_TO_BOTTOM_BUTTON_CLASS} codicon codicon-chevron-down`;
    button.hidden = true;
    button.setAttribute('aria-hidden', 'true');
    const label = nls.localize('theia/ai/chat-ui/chat-view-tree-widget/scrollToBottom', 'Jump to latest message');
    const activeStepLabel = nls.localize('qaap/mobileProjects/transcriptJumpToActiveStep', 'Back to current step');
    button.title = label;
    button.setAttribute('aria-label', label);
    const badge = document.createElement('span');
    badge.className = 'theia-mobile-agent-transcript-scroll-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.hidden = true;
    button.append(badge);

    const liveRegion = document.createElement('span');
    liveRegion.className = 'theia-mobile-agent-transcript-scroll-live-region';
    liveRegion.setAttribute('aria-live', 'polite');
    liveRegion.setAttribute('aria-atomic', 'true');

    mountHost.append(button, liveRegion);

    // New-message badge: while the user is scrolled away, count freshly appended
    // message rows (dedupe by message id — virtual-list remounts reuse ids).
    let unseenCount = 0;
    const seenMessageIds = new Set<string>();

    const updateBadge = (): void => {
        badge.hidden = unseenCount <= 0 || fabMode === 'active-step';
        badge.textContent = unseenCount > 99 ? '99+' : String(unseenCount);
        const baseLabel = fabMode === 'active-step' ? activeStepLabel : label;
        const nextLabel = unseenCount > 0 && fabMode !== 'active-step'
            ? nls.localize('qaap/mobileProjects/transcriptJumpToNew', 'Jump to {0} new messages', String(unseenCount))
            : baseLabel;
        button.setAttribute('aria-label', nextLabel);
        liveRegion.textContent = unseenCount > 0 && fabMode !== 'active-step' ? nextLabel : '';
    };

    const resetBadge = (): void => {
        unseenCount = 0;
        seenMessageIds.clear();
        updateBadge();
    };

    const snapshotSeenMessages = (scroller: HTMLElement | undefined): void => {
        seenMessageIds.clear();
        if (!scroller) {
            return;
        }
        for (const row of scroller.querySelectorAll<HTMLElement>('[data-transcript-message-id]')) {
            const id = row.getAttribute('data-transcript-message-id');
            if (id) {
                seenMessageIds.add(id);
            }
        }
    };

    const countNewMessages = (mutations: readonly MutationRecord[]): void => {
        if (!showButton) {
            return;
        }
        let counted = false;
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (!(node instanceof HTMLElement)) {
                    continue;
                }
                const id = node.getAttribute('data-transcript-message-id');
                if (id && !seenMessageIds.has(id)) {
                    seenMessageIds.add(id);
                    unseenCount++;
                    counted = true;
                }
            }
        }
        if (counted) {
            updateBadge();
        }
    };

    let boundScroller: HTMLElement | undefined;
    let scrollListener: (() => void) | undefined;
    let scrollEndListener: (() => void) | undefined;
    let resizeObserver: ResizeObserver | undefined;
    let contentObserver: MutationObserver | undefined;
    let showButton = false;
    let fabMode: TranscriptScrollFabMode = 'bottom';
    let debounceTimer: number | undefined;
    let syncRaf = 0;
    let disposed = false;
    // Only a host that has been in the document can be "detached"; one built offscreen and
    // inserted later must not be torn down by mutations that happen before insertion.
    let wasConnected = mountHost.isConnected;

    const setButtonVisible = (visible: boolean, mode: TranscriptScrollFabMode = fabMode): void => {
        if (showButton === visible && fabMode === mode) {
            return;
        }
        showButton = visible;
        fabMode = mode;
        button.hidden = !visible;
        button.classList.toggle(TRANSCRIPT_SCROLL_TO_BOTTOM_VISIBLE_CLASS, visible);
        button.classList.toggle(TRANSCRIPT_SCROLL_TO_BOTTOM_ACTIVE_STEP_CLASS, visible && mode === 'active-step');
        button.setAttribute('aria-hidden', visible ? 'false' : 'true');
        const baseLabel = mode === 'active-step' ? activeStepLabel : label;
        button.title = baseLabel;
        if (visible) {
            snapshotSeenMessages(boundScroller);
        } else {
            resetBadge();
        }
        updateBadge();
    };

    const clearShowDebounce = (): void => {
        if (debounceTimer !== undefined) {
            window.clearTimeout(debounceTimer);
            debounceTimer = undefined;
        }
    };

    const hideButtonImmediately = (): void => {
        clearShowDebounce();
        setButtonVisible(false, 'bottom');
    };

    const readShouldShow = (scroller: HTMLElement | undefined): { visible: boolean; mode: TranscriptScrollFabMode } => {
        // A detached scroller (DOM swapped out between a deferred timer and its execution, or a
        // torn-down test host) has no computed style to read — treat as hidden.
        if (!scroller || !scroller.isConnected) {
            return { visible: false, mode: 'bottom' };
        }
        const state = readTranscriptScrollToBottomState(scroller, mountHost);
        const showBottom = shouldShowTranscriptScrollToBottomState(state);
        const mode = resolveTranscriptScrollFabMode(scroller, state.nearBottomThresholdPx);
        const visible = !state.emptyChat && (showBottom || mode === 'active-step');
        return { visible, mode: visible ? mode : 'bottom' };
    };

    const scheduleShowIfStillNeeded = (): void => {
        if (debounceTimer !== undefined) {
            return;
        }
        debounceTimer = window.setTimeout(() => {
            debounceTimer = undefined;
            const next = readShouldShow(boundScroller);
            if (next.visible) {
                setButtonVisible(true, next.mode);
            }
        }, SCROLL_BUTTON_GRACE_PERIOD_MS);
    };

    const applyScrollVisibility = (): void => {
        if (disposed) {
            return;
        }
        const next = readShouldShow(boundScroller);
        if (!next.visible) {
            hideButtonImmediately();
            return;
        }
        if (!showButton) {
            scheduleShowIfStillNeeded();
            return;
        }
        setButtonVisible(true, next.mode);
    };

    const onScrollerScroll = (): void => {
        // When the FAB is currently visible, evaluate immediately so reaching the bottom hides
        // it with zero frame lag. While hidden, coalesce scroll checks to one rAF to avoid
        // synchronous getComputedStyle + getBoundingClientRect layout thrash on every scroll event.
        if (showButton || typeof requestAnimationFrame !== 'function') {
            applyScrollVisibility();
            return;
        }
        scheduleSync();
    };

    const scheduleSync = (): void => {
        // No frame scheduler (jsdom, detached realms): there is no layout to sync against.
        if (syncRaf || disposed || typeof requestAnimationFrame !== 'function') {
            return;
        }
        syncRaf = requestAnimationFrame(() => {
            syncRaf = 0;
            applyScrollVisibility();
        });
    };

    const unbindScroller = (): void => {
        if (boundScroller && scrollListener) {
            boundScroller.removeEventListener('scroll', scrollListener);
        }
        if (boundScroller && scrollEndListener) {
            boundScroller.removeEventListener('touchend', scrollEndListener);
            if ('onscrollend' in boundScroller) {
                boundScroller.removeEventListener('scrollend', scrollEndListener);
            }
        }
        resizeObserver?.disconnect();
        resizeObserver = undefined;
        contentObserver?.disconnect();
        contentObserver = undefined;
        scrollListener = undefined;
        scrollEndListener = undefined;
        boundScroller = undefined;
    };

    const bindScroller = (scroller: HTMLElement | undefined): void => {
        if (scroller === boundScroller) {
            scheduleSync();
            return;
        }
        unbindScroller();
        boundScroller = scroller;
        if (!scroller) {
            hideButtonImmediately();
            return;
        }
        scrollListener = onScrollerScroll;
        scrollEndListener = onScrollerScroll;
        scroller.addEventListener('scroll', scrollListener, { passive: true });
        scroller.addEventListener('touchend', scrollEndListener, { passive: true });
        if ('onscrollend' in scroller) {
            scroller.addEventListener('scrollend', scrollEndListener, { passive: true });
        }
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(() => {
                if (!disposeIfDetached()) {
                    scheduleSync();
                }
            });
            resizeObserver.observe(scroller);
        }
        contentObserver = new MutationObserver(mutations => {
            if (disposeIfDetached()) {
                return;
            }
            countNewMessages(mutations);
            scheduleSync();
        });
        contentObserver.observe(scroller, { childList: true, subtree: true });
        scheduleSync();
    };

    const resolveAndBindScroller = (): void => {
        if (!disposeIfDetached()) {
            bindScroller(resolveTranscriptScroller(mountHost));
        }
    };

    button.addEventListener('click', (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        const scroller = boundScroller;
        if (!scroller || button.hidden) {
            return;
        }
        const clickMode = fabMode;
        const scrollController = ensureTranscriptScrollController(scroller);
        clearTranscriptUserScrollIntent(scroller);
        hideButtonImmediately();
        if (clickMode === 'active-step') {
            const streamingRow = findTranscriptStreamingAgentRow(scroller);
            if (streamingRow) {
                scrollController.notifyUserDetach('active-step');
                scrollController.markProgrammaticScroll(500);
                scrollTranscriptElementIntoView(
                    scroller,
                    resolveTranscriptActiveStepScrollTarget(streamingRow),
                );
                const resync = (): void => onScrollerScroll();
                if ('onscrollend' in scroller) {
                    scroller.addEventListener('scrollend', resync, { once: true });
                }
                window.setTimeout(resync, 480);
                return;
            }
        }
        scrollController.jumpToLatest();
        scrollController.markProgrammaticScroll(600);
        scrollTranscriptToEnd(scroller);
        scrollController.onContentChanged(scroller);
        const resync = (): void => onScrollerScroll();
        if ('onscrollend' in scroller) {
            scroller.addEventListener('scrollend', resync, { once: true });
        }
        window.setTimeout(resync, 480);
    });

    const mutationObserver = new MutationObserver(resolveAndBindScroller);

    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (syncRaf && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(syncRaf);
        }
        syncRaf = 0;
        clearShowDebounce();
        mutationObserver.disconnect();
        unbindScroller();
        button.remove();
        liveRegion.remove();
        mountHost.classList.remove(TRANSCRIPT_SCROLL_TO_BOTTOM_MOUNT_CLASS);
    };

    /**
     * Transcript hosts are recreated on conversation switches, and not every path disposes the
     * old controller. Observer callbacks run asynchronously (microtask / frame), so a host that
     * is merely moved in the DOM is connected again by then; one that is still detached is gone
     * — release its observers and timers instead of keeping them alive with the old subtree.
     */
    function disposeIfDetached(): boolean {
        if (mountHost.isConnected) {
            wasConnected = true;
        } else if (wasConnected && !disposed) {
            dispose();
        }
        return disposed;
    }

    mutationObserver.observe(mountHost, { childList: true, subtree: false });
    resolveAndBindScroller();

    return Disposable.create(dispose);
}
