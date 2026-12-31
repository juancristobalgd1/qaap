// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import {
    reduceTranscriptScrollPhase,
    transcriptScrollPhaseAllowsAutoFollow,
    transcriptScrollPhaseAllowsViewportMutation,
    type TranscriptScrollIntentEvent,
    type TranscriptScrollPhase,
} from '../common/qaap-transcript-scroll-intent-machine';
import {
    isTranscriptAtMaxScroll,
    TRANSCRIPT_SCROLL_TO_BOTTOM_NEAR_BOTTOM_PX,
} from '../common/qaap-transcript-scroll-to-bottom';
import { isTranscriptScrollNearBottom } from '../common/qaap-transcript-user-scroll-pin';

/** Keep in sync with `qaap-transcript-scroll-intent` (string literal avoids circular import). */
const TRANSCRIPT_USER_SCROLL_INTENT_AT_ATTR = 'data-transcript-user-scroll-intent-at';
const TRANSCRIPT_USER_SCROLL_INTENT_REASON_ATTR = 'data-transcript-user-scroll-intent-reason';
/**
 * Reading-runway chrome the consumer (render-ui) installs to pin a turn for reading.
 * Cleared here whenever the reader (re)adopts the live edge, otherwise the runway
 * spacer would leave dead space below the tail that follow-tail scrolls into.
 */
const TRANSCRIPT_READING_RUNWAY_CLASS = 'theia-mod-transcript-reading-runway';
const TRANSCRIPT_READING_ANCHOR_CLASS = 'theia-mod-transcript-reading-anchor';
const TRANSCRIPT_READING_CONTEXT_PROPERTY = '--qaap-transcript-reading-context-px';
const TRANSCRIPT_READING_RUNWAY_PROPERTY = '--qaap-transcript-reading-runway-px';

const TRANSCRIPT_ANCHOR_SELECTOR = [
    '[data-transcript-message-id]',
    '.theia-mobile-agent-transcript-msg',
    '[data-transcript-activity-row]',
].join(', ');
const DEFAULT_PROGRAMMATIC_SCROLL_MS = 120;
const SMOOTH_PROGRAMMATIC_SCROLL_MS = 520;
const USER_GESTURE_SCROLL_WINDOW_MS = 500;

export interface TranscriptScrollAnchor {
    readonly top: number;
    readonly messageId?: string;
    readonly element?: HTMLElement;
    readonly offsetTop?: number;
    /**
     * The controller's user-scroll epoch when the anchor was captured. A preserve-anchor
     * restore runs one or two frames after the capture; if the reader scrolled in between,
     * comparing the anchor's viewport offset would read their own gesture as a layout shift
     * and scroll them back. Native scroll anchoring already absorbs real shifts meanwhile.
     */
    readonly userScrollEpoch?: number;
}

function eventHasTranscriptScrollIntent(event: KeyboardEvent): boolean {
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && ['f', 'g'].includes(key)) {
        return true;
    }
    if (key === 'escape') {
        return true;
    }
    return ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'].includes(event.key);
}

function findTranscriptAnchorElement(scroller: HTMLElement, messageId: string): HTMLElement | undefined {
    return [...scroller.querySelectorAll<HTMLElement>('[data-transcript-message-id]')]
        .find(candidate => candidate.getAttribute('data-transcript-message-id') === messageId);
}

export function captureTranscriptScrollAnchor(scroller: HTMLElement): TranscriptScrollAnchor {
    const scrollerRect = scroller.getBoundingClientRect();
    const isVisibleAnchor = (candidate: HTMLElement): boolean => candidate.getBoundingClientRect().bottom >= scrollerRect.top + 8;
    const messageCandidates = [...scroller.querySelectorAll<HTMLElement>('[data-transcript-message-id]')];
    const element = messageCandidates.find(isVisibleAnchor)
        ?? [...scroller.querySelectorAll<HTMLElement>(TRANSCRIPT_ANCHOR_SELECTOR)].find(isVisibleAnchor);
    return {
        top: scroller.scrollTop,
        messageId: element?.getAttribute('data-transcript-message-id') ?? undefined,
        element,
        offsetTop: element ? element.getBoundingClientRect().top - scrollerRect.top : undefined,
    };
}

/**
 * Smallest scroll correction worth writing. Sub-pixel restores only cost a reflow + a
 * spurious `scroll` event (which re-runs every scroll listener) without moving the viewport,
 * so during detached streaming — where this runs on every SSE tick — they read as jank.
 */
const ANCHOR_RESTORE_MIN_DELTA_PX = 0.5;

/** Returns `true` only when the viewport actually moved, so callers can skip follow-up work. */
export function restoreTranscriptScrollAnchor(scroller: HTMLElement, anchor: TranscriptScrollAnchor): boolean {
    const element = anchor.messageId
        ? findTranscriptAnchorElement(scroller, anchor.messageId) ?? anchor.element
        : anchor.element;
    if (!element?.isConnected || anchor.offsetTop === undefined) {
        if (Math.abs(scroller.scrollTop - anchor.top) < ANCHOR_RESTORE_MIN_DELTA_PX) {
            return false;
        }
        scroller.scrollTop = anchor.top;
        return true;
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const currentOffset = element.getBoundingClientRect().top - scrollerRect.top;
    const delta = currentOffset - anchor.offsetTop;
    if (Math.abs(delta) < ANCHOR_RESTORE_MIN_DELTA_PX) {
        return false;
    }
    scroller.scrollTop += delta;
    return true;
}

type TranscriptScrollReconcileIntent =
    | { readonly kind: 'follow-tail' }
    | { readonly kind: 'position-turn'; readonly row: HTMLElement }
    | { readonly kind: 'preserve-anchor'; readonly anchor: TranscriptScrollAnchor; readonly settlePass?: boolean };

/** Distance from the live edge that still counts as "glued" for follow writes. */
const FOLLOW_BOTTOM_LATCH_EPSILON_PX = 24;

export class TranscriptScrollController {
    protected currentPhase: TranscriptScrollPhase = 'idle';
    protected currentConversationId: string | undefined;
    protected programmaticScrollUntil = 0;
    /** Bumped by every user scroll input (wheel, touch, pointer, keys, gesture-driven scroll). */
    protected userScrollEpoch = 0;
    /**
     * From the first input of a wheel/touch/key gesture until it settles. The gesture's scroll
     * lands a frame after its input event (and may be attributed to a programmatic-scroll
     * window), so an anchor captured meanwhile is stale: no preserve-anchor write while true.
     */
    protected userGestureActive = false;
    /** scrollTop each preserve-anchor left the viewport at, so its settle pass recognises its own write. */
    protected readonly anchorScrollTops = new WeakMap<TranscriptScrollAnchor, number>();
    protected reconcileRaf = 0;
    protected reconcileScroller: HTMLElement | undefined;
    protected reconcileIntent: TranscriptScrollReconcileIntent | undefined;
    protected reconcileNeedsSettlePass = false;
    /**
     * High-water scrollHeight while glued to the live edge. Shrinks that do not
     * exceed this height must not trigger a chase write (grow→scroll→shrink→clamp bounce).
     */
    protected followBottomLatchedScrollHeight = 0;

    constructor(protected readonly primaryScroller: HTMLElement) { }

    get phase(): TranscriptScrollPhase {
        return this.currentPhase;
    }

    get conversationId(): string | undefined {
        return this.currentConversationId;
    }

    shouldFollowTail(): boolean {
        return transcriptScrollPhaseAllowsAutoFollow(this.currentPhase);
    }

    markProgrammaticScroll(durationMs = DEFAULT_PROGRAMMATIC_SCROLL_MS): void {
        this.programmaticScrollUntil = Math.max(this.programmaticScrollUntil, Date.now() + Math.max(0, durationMs));
    }

    notifyUserDetach(reason?: string): void {
        this.clearFollowBottomLatch();
        this.transition({ type: 'user-detach', reason });
    }

    jumpToLatest(): void {
        this.primaryScroller.removeAttribute(TRANSCRIPT_USER_SCROLL_INTENT_AT_ATTR);
        this.primaryScroller.removeAttribute(TRANSCRIPT_USER_SCROLL_INTENT_REASON_ATTR);
        this.enterFollowingLiveEdge();
        this.transition({ type: 'jump-to-latest' });
    }

    beginConversation(conversationId: string): void {
        this.currentConversationId = conversationId;
        this.clearReadingRunway();
        this.cancelPendingPositionTurn();
        this.clearFollowBottomLatch();
        this.transition({ type: 'conversation-open' });
    }

    protected clearFollowBottomLatch(): void {
        this.followBottomLatchedScrollHeight = 0;
    }

    /**
     * Adopt the live edge from a discrete decision point — Jump to latest, a
     * gesture that settled on the live edge, or a turn submitted while the reader
     * was already near the edge. Drops the reading-runway spacer, any queued
     * position-turn / preserve-anchor intents, and the follow latch so the follow
     * path can re-glue cleanly. Never called from the passive streaming path:
     * near-bottom proximity during streaming must not auto-follow.
     */
    protected enterFollowingLiveEdge(): void {
        this.clearReadingRunway();
        this.cancelPendingPositionTurn();
        this.cancelPendingPreserveAnchor();
        this.clearFollowBottomLatch();
        document.getSelection()?.removeAllRanges();
    }

    protected clearReadingRunway(): void {
        this.primaryScroller.classList.remove(TRANSCRIPT_READING_RUNWAY_CLASS);
        this.primaryScroller.style.removeProperty(TRANSCRIPT_READING_CONTEXT_PROPERTY);
        this.primaryScroller.style.removeProperty(TRANSCRIPT_READING_RUNWAY_PROPERTY);
        this.primaryScroller.querySelectorAll(`.${TRANSCRIPT_READING_ANCHOR_CLASS}`).forEach(element => {
            element.classList.remove(TRANSCRIPT_READING_ANCHOR_CLASS);
        });
    }

    protected isScrollerNearLiveEdge(scroller: HTMLElement): boolean {
        return isTranscriptScrollNearBottom(
            scroller.scrollTop,
            scroller.clientHeight,
            scroller.scrollHeight,
            TRANSCRIPT_SCROLL_TO_BOTTOM_NEAR_BOTTOM_PX,
        );
    }

    /**
     * Submit-time opt-in: when the reader was sitting on the live edge as a new
     * turn is placed, adopt following (Claude Code style) instead of pinning the
     * turn header and detaching. Proximity is read from the *real* scroll
     * position, so the choice tracks where the reader actually is rather than a
     * latched phase — this is the hybrid decision the reader controls. Returns
     * true when following was adopted.
     */
    adoptFollowingFromLiveEdge(): boolean {
        if (!this.isScrollerNearLiveEdge(this.primaryScroller)) {
            return false;
        }
        this.enterFollowingLiveEdge();
        this.transition({ type: 'jump-to-latest' });
        return true;
    }

    /** Drop a queued position-turn reconciliation so follow-tail can own the frame. */
    cancelPendingPositionTurn(): void {
        if (this.reconcileIntent?.kind === 'position-turn') {
            this.reconcileIntent = undefined;
            this.reconcileNeedsSettlePass = false;
        }
        if (this.reconcileRaf && !this.reconcileIntent) {
            cancelAnimationFrame(this.reconcileRaf);
            this.reconcileRaf = 0;
            this.reconcileScroller = undefined;
        }
    }

    /** Bind conversation identity without resetting follow/detach phase. */
    bindConversationId(conversationId: string): void {
        this.currentConversationId = conversationId;
    }

    beginRestore(): void {
        this.transition({ type: 'restore-start' });
    }

    completeRestore(): void {
        this.transition({ type: 'restore-done' });
    }

    beginPositionTurn(): void {
        this.transition({ type: 'position-turn-start' });
    }

    /** Finish placing the turn; leaves phase detached so streaming does not chase. */
    completePositionTurn(): void {
        this.transition({ type: 'position-turn-done' });
    }

    captureAnchor(scroller: HTMLElement): TranscriptScrollAnchor {
        return { ...captureTranscriptScrollAnchor(scroller), userScrollEpoch: this.userScrollEpoch };
    }

    restoreAnchor(scroller: HTMLElement, anchor: TranscriptScrollAnchor): boolean {
        const kind = this.currentPhase === 'restoring' ? 'restore' : 'preserve-anchor';
        if (!transcriptScrollPhaseAllowsViewportMutation(this.currentPhase, kind)) {
            return false;
        }
        if (kind === 'preserve-anchor') {
            if (this.userGestureActive
                || (anchor.userScrollEpoch !== undefined && anchor.userScrollEpoch !== this.userScrollEpoch)) {
                // The reader is scrolling, or scrolled since the capture: their gesture wins and
                // native scroll anchoring absorbs layout shifts meanwhile (see TranscriptScrollAnchor).
                return false;
            }
            // A busy main thread can apply a wheel/touch scroll (on the compositor) before its input
            // event is even dispatched, so events alone cannot tell. If anything other than this
            // controller moved the viewport since the capture — the reader, or native scroll
            // anchoring compensating the shift itself — the anchor is stale: never write over it.
            const expectedTop = this.anchorScrollTops.get(anchor) ?? anchor.top;
            if (Math.abs(scroller.scrollTop - expectedTop) >= 1) {
                return false;
            }
        }
        // Mark before the write so the (async) scroll event is attributed to us; roll the
        // window back when the restore is a sub-pixel no-op so a genuine user gesture arriving
        // in the same window is not misread as programmatic.
        const previousProgrammaticUntil = this.programmaticScrollUntil;
        this.markProgrammaticScroll();
        const moved = restoreTranscriptScrollAnchor(scroller, anchor);
        if (!moved) {
            this.programmaticScrollUntil = previousProgrammaticUntil;
        } else {
            this.anchorScrollTops.set(anchor, scroller.scrollTop);
        }
        return moved;
    }

    /** Preserve viewport anchor after layout settles (optionally twice for full rebuilds). */
    schedulePreserveAnchor(scroller: HTMLElement, anchor: TranscriptScrollAnchor): void {
        this.scheduleScrollReconciliation(scroller, { kind: 'preserve-anchor', anchor });
    }

    /** True while a deferred preserve-anchor reconciliation is queued. */
    isPreserveAnchorPending(): boolean {
        return this.reconcileIntent?.kind === 'preserve-anchor';
    }

    cancelPendingPreserveAnchor(): void {
        if (this.reconcileIntent?.kind === 'preserve-anchor') {
            this.reconcileIntent = undefined;
            this.reconcileNeedsSettlePass = false;
        }
        if (this.reconcileRaf && !this.reconcileIntent) {
            cancelAnimationFrame(this.reconcileRaf);
            this.reconcileRaf = 0;
            this.reconcileScroller = undefined;
        }
    }

    /** One scroll decision per animation frame — follow OR preserve, never both. */
    scheduleScrollReconciliation(scroller: HTMLElement, intent: TranscriptScrollReconcileIntent): void {
        this.reconcileScroller = scroller;
        this.reconcileIntent = this.mergeReconcileIntent(intent);
        if (this.reconcileIntent.kind === 'follow-tail') {
            this.reconcileNeedsSettlePass = false;
        } else if (intent.kind === 'preserve-anchor' && !intent.settlePass) {
            this.reconcileNeedsSettlePass = true;
        }
        if (this.reconcileRaf) {
            return;
        }
        this.reconcileRaf = requestAnimationFrame(() => {
            this.reconcileRaf = 0;
            this.flushScrollReconciliation();
        });
    }

    protected mergeReconcileIntent(next: TranscriptScrollReconcileIntent): TranscriptScrollReconcileIntent {
        const current = this.reconcileIntent;
        if (!current) {
            return next;
        }
        if (next.kind === 'position-turn') {
            return next;
        }
        if (current.kind === 'position-turn') {
            return current;
        }
        if (next.kind === 'follow-tail' || current.kind === 'follow-tail') {
            return { kind: 'follow-tail' };
        }
        return next;
    }

    protected flushScrollReconciliation(): void {
        const scroller = this.reconcileScroller;
        const intent = this.reconcileIntent;
        const needsSettle = this.reconcileNeedsSettlePass;
        this.reconcileScroller = undefined;
        this.reconcileIntent = undefined;
        this.reconcileNeedsSettlePass = false;
        if (!scroller || !intent) {
            return;
        }
        if (intent.kind === 'position-turn') {
            if (typeof window !== 'undefined'
                && new URLSearchParams(window.location.search).get('qaapRenderMetrics') === '1') {
                // eslint-disable-next-line no-console
                console.log('[QAAP scroll trace] flush position-turn', JSON.stringify({
                    phase: this.currentPhase,
                    connected: intent.row.isConnected,
                    scrollTop: scroller.scrollTop,
                    scrollHeight: scroller.scrollHeight,
                    clientHeight: scroller.clientHeight,
                    rowTop: intent.row.getBoundingClientRect().top,
                }));
            }
            if (this.currentPhase === 'positioning-turn' && intent.row.isConnected) {
                this.placeReadingPosition(scroller, intent.row);
                this.completePositionTurn();
            }
            return;
        }
        if (this.shouldFollowTail()) {
            this.scrollToTail(scroller, 'auto');
            return;
        }
        if (intent.kind === 'preserve-anchor') {
            this.restoreAnchor(scroller, intent.anchor);
            if (needsSettle) {
                this.scheduleScrollReconciliation(scroller, {
                    kind: 'preserve-anchor',
                    anchor: intent.anchor,
                    settlePass: true,
                });
            }
        }
    }

    scrollToTail(scroller: HTMLElement, behavior: ScrollBehavior = 'auto'): void {
        if (!transcriptScrollPhaseAllowsViewportMutation(this.currentPhase, 'follow-tail')) {
            return;
        }
        const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        // Already glued to the live edge — skip the write so activity-row /
        // virtual-list height thrash cannot chase scrollTop up and down.
        if (behavior === 'auto' && isTranscriptAtMaxScroll(
            scroller.scrollTop,
            scroller.clientHeight,
            scroller.scrollHeight,
        )) {
            this.followBottomLatchedScrollHeight = Math.max(
                this.followBottomLatchedScrollHeight,
                scroller.scrollHeight,
            );
            this.markProgrammaticScroll(DEFAULT_PROGRAMMATIC_SCROLL_MS);
            return;
        }
        // Shrink while following: browser already clamped scrollTop. Chasing the
        // smaller max recreates the grow→scroll→shrink→clamp bounce.
        if (
            behavior === 'auto'
            && this.followBottomLatchedScrollHeight > 0
            && scroller.scrollHeight <= this.followBottomLatchedScrollHeight
            && (maxScrollTop - scroller.scrollTop) <= FOLLOW_BOTTOM_LATCH_EPSILON_PX
        ) {
            this.markProgrammaticScroll(DEFAULT_PROGRAMMATIC_SCROLL_MS);
            return;
        }
        this.markProgrammaticScroll(behavior === 'smooth' ? SMOOTH_PROGRAMMATIC_SCROLL_MS : DEFAULT_PROGRAMMATIC_SCROLL_MS);
        scroller.scrollTo({ top: maxScrollTop, behavior });
        this.followBottomLatchedScrollHeight = Math.max(
            this.followBottomLatchedScrollHeight,
            scroller.scrollHeight,
        );
    }

    /** Place a turn near the top with prior context (open/restore or gated position-turn). */
    placeReadingPosition(scroller: HTMLElement, row: HTMLElement): void {
        const kind = this.currentPhase === 'restoring' ? 'restore' : 'position-turn';
        if (!transcriptScrollPhaseAllowsViewportMutation(this.currentPhase, kind)) {
            return;
        }
        const scrollerRect = scroller.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const contextPx = Math.min(96, Math.max(40, Math.round(scroller.clientHeight * 0.14)));
        const nextTop = scroller.scrollTop + rowRect.top - scrollerRect.top - contextPx;
        this.markProgrammaticScroll();
        scroller.scrollTo({
            top: Math.max(0, Math.min(nextTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight))),
            behavior: 'auto',
        });
    }

    positionTurnStart(scroller: HTMLElement, row: HTMLElement): void {
        if (!transcriptScrollPhaseAllowsViewportMutation(this.currentPhase, 'position-turn')) {
            return;
        }
        this.placeReadingPosition(scroller, row);
    }

    /**
     * Place a newly inserted turn on the next animation frame. Full transcript
     * rendering swaps the row DOM before the browser has committed
     * content-visibility and markdown layout; measuring synchronously can
     * therefore clamp against the previous scroll range. This is one
     * reconciliation write, and an intervening user gesture cancels it through
     * the phase guard.
     */
    schedulePositionTurnStart(scroller: HTMLElement, row: HTMLElement): void {
        if (!transcriptScrollPhaseAllowsViewportMutation(this.currentPhase, 'position-turn')) {
            return;
        }
        if (typeof window !== 'undefined'
            && new URLSearchParams(window.location.search).get('qaapRenderMetrics') === '1') {
            // eslint-disable-next-line no-console
            console.log('[QAAP scroll trace] schedule position-turn', JSON.stringify({
                phase: this.currentPhase,
                connected: row.isConnected,
                scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight,
                clientHeight: scroller.clientHeight,
                rowTop: row.getBoundingClientRect().top,
            }));
        }
        this.scheduleScrollReconciliation(scroller, { kind: 'position-turn', row });
    }

    onContentChanged(scroller: HTMLElement): void {
        this.cancelPendingPreserveAnchor();
        if (!this.shouldFollowTail()) {
            return;
        }
        const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const distanceFromBottom = maxScrollTop - scroller.scrollTop;
        if (isTranscriptAtMaxScroll(
            scroller.scrollTop,
            scroller.clientHeight,
            scroller.scrollHeight,
        )) {
            // Content did not push us off the live edge (shrink / no-op patch).
            this.followBottomLatchedScrollHeight = Math.max(
                this.followBottomLatchedScrollHeight,
                scroller.scrollHeight,
            );
            this.markProgrammaticScroll(DEFAULT_PROGRAMMATIC_SCROLL_MS);
            return;
        }
        if (
            this.followBottomLatchedScrollHeight > 0
            && scroller.scrollHeight <= this.followBottomLatchedScrollHeight
            && distanceFromBottom <= FOLLOW_BOTTOM_LATCH_EPSILON_PX
        ) {
            // Transient shrink under the latched high-water — stay put.
            this.markProgrammaticScroll(DEFAULT_PROGRAMMATIC_SCROLL_MS);
            return;
        }
        this.scheduleScrollReconciliation(scroller, { kind: 'follow-tail' });
    }

    bind(scroller: HTMLElement): Disposable {
        let touchActive = false;
        let gestureTimer: ReturnType<typeof setTimeout> | undefined;
        let resizeObserver: ResizeObserver | undefined;
        let childObserver: MutationObserver | undefined;
        /**
         * The reader crossed into the live-edge band while still scrolling. Re-attaching
         * mid-gesture lets the next streaming tick snap the viewport to the tail while the
         * finger/wheel is still moving — the reader's own scroll is yanked out from under
         * them. Hold the intent and settle it once the gesture ends.
         */
        let pendingReturnToLiveEdge = false;

        const isNearLiveEdge = (): boolean => isTranscriptScrollNearBottom(
            scroller.scrollTop,
            scroller.clientHeight,
            scroller.scrollHeight,
            TRANSCRIPT_SCROLL_TO_BOTTOM_NEAR_BOTTOM_PX,
        );
        const settleGesture = (): void => {
            this.userGestureActive = false;
            if (!pendingReturnToLiveEdge) {
                return;
            }
            pendingReturnToLiveEdge = false;
            // Re-check against the settled position: momentum may have carried the reader
            // back out of the band after the last scroll event.
            if (isNearLiveEdge()) {
                this.enterFollowingLiveEdge();
                this.transition({ type: 'user-return-to-live-edge' });
            }
        };
        const clearGestureTimer = (): void => {
            if (gestureTimer !== undefined) {
                clearTimeout(gestureTimer);
                gestureTimer = undefined;
            }
        };
        const expireGesture = (): void => {
            clearGestureTimer();
            gestureTimer = setTimeout(() => {
                gestureTimer = undefined;
                if (!touchActive) {
                    settleGesture();
                }
            }, USER_GESTURE_SCROLL_WINDOW_MS);
        };
        const onWheel = (event: WheelEvent): void => {
            this.userGestureActive = true;
            this.userScrollEpoch++;
            this.programmaticScrollUntil = 0;
            pendingReturnToLiveEdge = false;
            this.notifyUserDetach('wheel');
            expireGesture();
        };
        const onTouchStart = (): void => {
            touchActive = true;
            this.userGestureActive = true;
            this.userScrollEpoch++;
            this.programmaticScrollUntil = 0;
            pendingReturnToLiveEdge = false;
            this.notifyUserDetach('touch');
            expireGesture();
        };
        const onTouchMove = (): void => {
            this.userGestureActive = true;
            this.userScrollEpoch++;
            this.programmaticScrollUntil = 0;
            expireGesture();
        };
        const onTouchEnd = (): void => {
            touchActive = false;
            expireGesture();
        };
        const onPointerDown = (event: PointerEvent): void => {
            if (event.pointerType !== 'mouse' || event.buttons > 0) {
                this.userGestureActive = true;
                this.userScrollEpoch++;
                this.programmaticScrollUntil = 0;
                pendingReturnToLiveEdge = false;
                this.notifyUserDetach('pointer');
                expireGesture();
            }
        };
        const onKeydown = (event: KeyboardEvent): void => {
            if (eventHasTranscriptScrollIntent(event)) {
                this.userGestureActive = true;
                this.userScrollEpoch++;
                this.programmaticScrollUntil = 0;
                pendingReturnToLiveEdge = false;
                this.notifyUserDetach('keyboard');
                expireGesture();
            }
        };
        const onScroll = (): void => {
            const nearBottom = isTranscriptScrollNearBottom(
                scroller.scrollTop,
                scroller.clientHeight,
                scroller.scrollHeight,
                TRANSCRIPT_SCROLL_TO_BOTTOM_NEAR_BOTTOM_PX,
            );
            if (Date.now() <= this.programmaticScrollUntil) {
                if (nearBottom) {
                    this.transition({ type: 'programmatic-near-bottom' });
                }
                return;
            }
            if (!this.userGestureActive) {
                return;
            }
            this.userScrollEpoch++;
            if (nearBottom) {
                // Arm, do not attach: settleGesture() commits once scrolling stops.
                pendingReturnToLiveEdge = true;
            } else {
                pendingReturnToLiveEdge = false;
                this.notifyUserDetach('scroll');
            }
            expireGesture();
        };
        // `scrollend` (where supported) settles the gesture the moment momentum stops,
        // instead of waiting out the full gesture window.
        const onScrollEnd = (): void => {
            if (!touchActive) {
                clearGestureTimer();
                settleGesture();
            }
        };

        // A DOM patch can finish before deferred rows, markdown, images, or
        // content-visibility have contributed their final height. Mutation-time
        // reconciliation alone then leaves a following viewport above the new
        // live edge. Observe row boxes and feed those post-layout changes back
        // through the same one-rAF reconciliation path.
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(() => {
                if (this.shouldFollowTail()) {
                    this.onContentChanged(scroller);
                }
            });
            const observeChildren = (): void => {
                for (const child of scroller.children) {
                    if (child instanceof HTMLElement) {
                        resizeObserver?.observe(child);
                    }
                }
            };
            observeChildren();
            if (typeof MutationObserver !== 'undefined') {
                childObserver = new MutationObserver(observeChildren);
                childObserver.observe(scroller, { childList: true });
            }
        }

        scroller.addEventListener('wheel', onWheel, { passive: true });
        scroller.addEventListener('touchstart', onTouchStart, { passive: true });
        scroller.addEventListener('touchmove', onTouchMove, { passive: true });
        scroller.addEventListener('touchend', onTouchEnd, { passive: true });
        scroller.addEventListener('pointerdown', onPointerDown, { passive: true });
        scroller.addEventListener('keydown', onKeydown);
        scroller.addEventListener('scroll', onScroll, { passive: true });
        if ('onscrollend' in scroller) {
            scroller.addEventListener('scrollend', onScrollEnd, { passive: true });
        }

        return Disposable.create(() => {
            clearGestureTimer();
            this.userGestureActive = false;
            childObserver?.disconnect();
            resizeObserver?.disconnect();
            scroller.removeEventListener('wheel', onWheel);
            scroller.removeEventListener('touchstart', onTouchStart);
            scroller.removeEventListener('touchmove', onTouchMove);
            scroller.removeEventListener('touchend', onTouchEnd);
            scroller.removeEventListener('pointerdown', onPointerDown);
            scroller.removeEventListener('keydown', onKeydown);
            scroller.removeEventListener('scroll', onScroll);
            if ('onscrollend' in scroller) {
                scroller.removeEventListener('scrollend', onScrollEnd);
            }
        });
    }

    protected transition(event: TranscriptScrollIntentEvent): void {
        this.currentPhase = reduceTranscriptScrollPhase(this.currentPhase, event);
    }
}

const transcriptScrollControllers = new WeakMap<HTMLElement, TranscriptScrollController>();

export function getTranscriptScrollController(scroller: HTMLElement): TranscriptScrollController | undefined {
    return transcriptScrollControllers.get(scroller);
}

export function ensureTranscriptScrollController(scroller: HTMLElement): TranscriptScrollController {
    let controller = transcriptScrollControllers.get(scroller);
    if (!controller) {
        controller = new TranscriptScrollController(scroller);
        transcriptScrollControllers.set(scroller, controller);
    }
    return controller;
}
