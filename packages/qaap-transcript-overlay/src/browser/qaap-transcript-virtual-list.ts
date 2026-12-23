// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { isTranscriptDocumentVisible } from '../common/qaap-transcript-document-visibility';
import {
    formatTranscriptGpuLayerTransform,
    TRANSCRIPT_GPU_LAYER_CLASS,
} from '../common/qaap-transcript-gpu-compositor';
import {
    buildVirtualListOffsets,
    resolveVirtualListVisibleRange,
} from '../common/qaap-transcript-virtual-list-math';
import { TRANSCRIPT_SCROLL_TO_BOTTOM_NEAR_BOTTOM_PX } from '../common/qaap-transcript-scroll-to-bottom';
import { getTranscriptScrollController } from './qaap-transcript-scroll-controller';

export {
    TRANSCRIPT_VIRTUAL_MIN_MESSAGES,
    TRANSCRIPT_VIRTUAL_MIN_MESSAGES_NARROW,
} from '../common/qaap-transcript-virtual-list-policy';

// Agent turns (with tool output) dominate transcript height and run far taller than a chat line,
// so a low estimate makes the virtualized total swing as rows measure. ~200px is closer to the
// observed per-row average and keeps scroll-up more stable for the long threads that still virtualize.
export const TRANSCRIPT_VIRTUAL_DEFAULT_ITEM_HEIGHT = 200;
export const TRANSCRIPT_VIRTUAL_OVERSCAN_PX = 480;
/**
 * Coalescing window for height remeasurements. During token streaming, content reflows
 * fire ResizeObserver many times per second; without throttling, each fires a
 * `getBoundingClientRect()` over every visible row and a relayout, forcing layout
 * thrash. 100ms keeps the perceived scroll-pin smooth without backlogging measurements.
 */
export const TRANSCRIPT_VIRTUAL_MEASURE_THROTTLE_MS = 100;

/** Extra rows prepared in the direction of the scroll, in viewport heights: a fling must not outrun the mounted rows. */
export const TRANSCRIPT_VIRTUAL_SCROLL_LEAD_VIEWPORTS = 1;
/** A scroll with no event for this long, and no finger on the screen, has ended. */
export const TRANSCRIPT_VIRTUAL_SCROLL_IDLE_MS = 140;

/** Differences below this are the rounding of the browser's own coordinates, not a new height. */
const TRANSCRIPT_VIRTUAL_SIZE_TOLERANCE_PX = 0.05;

/** Rows entering the window can shift the target again; two passes are typical. */
const SCROLL_TO_INDEX_MAX_PASSES = 5;

export type TranscriptVirtualListRenderFn = (index: number) => HTMLElement;

export interface TranscriptVirtualListOptions {
    readonly scrollHost: HTMLElement;
    readonly defaultItemHeight?: number;
    readonly overscanPx?: number;
    readonly renderItem: TranscriptVirtualListRenderFn;
}

/**
 * Windowed transcript renderer — only mounts rows in (or near) the viewport.
 * The scroll host keeps native overflow so touch scroll and scroll-pin still work.
 *
 * Scroll frames are O(log n): prefix offsets are cached and rebuilt only when a
 * size actually changes, and row remeasurement (forced layout reads) runs only
 * when rows were just mounted or content reflowed — never on plain scrolling.
 *
 * Window/footer offsets use a GPU compositor translate (`translate3d`) so
 * scrolling does not invalidate paint of the mounted rows.
 */
export class TranscriptVirtualList implements Disposable {
    protected readonly defaultItemHeight: number;
    protected readonly overscanPx: number;
    protected readonly renderItem: TranscriptVirtualListRenderFn;
    protected readonly root: HTMLElement;
    protected readonly headerHost: HTMLElement;
    protected readonly spacer: HTMLElement;
    protected readonly window: HTMLElement;
    protected readonly footerHost: HTMLElement;
    protected readonly scrollHost: HTMLElement;
    protected readonly mounted = new Map<number, HTMLElement>();
    protected sizes: number[] = [];
    protected offsets: readonly number[] = [0];
    protected offsetsDirty = false;
    protected footerHeight = 0;
    protected itemCount = 0;
    protected disposed = false;
    protected rafId = 0;
    protected measureRafId = 0;
    protected measureRequested = true;
    protected measureTimeoutId: ReturnType<typeof setTimeout> | undefined;
    protected lastMeasureRanAt = 0;
    protected pendingWhileHidden = false;
    /**
     * Set by content-driven mutations only (item count, footer, measured row heights) so the
     * next `update()` re-asserts follow-tail. Never set from the scroll listener: `update()`
     * runs on scroll, and a follow write emits a scroll event, so an unconditional re-assert
     * loops at frame rate.
     */
    protected followReassertRequested = false;
    protected scrollListener: () => void;
    protected resizeObserver: ResizeObserver | undefined;
    protected visibilityListener: (() => void) | undefined;
    /**
     * Row the list was told to show, `contextPx` below the viewport top. Rows above it are first placed by estimate:
     * until the reader scrolls, a new measurement keeps this row still instead of letting it slide.
     */
    protected heldRow: { readonly index: number; readonly contextPx: number; readonly scrollTop: number } | undefined;

    /**
     * How far the rows are drawn above their offsets. Rows that enter above the reader are placed by estimate and then
     * measured; while a scroll runs, the difference goes here instead of into `scrollTop`, because writing `scrollTop`
     * stops the inertia on iOS. {@link settleScrollShift} moves it into `scrollTop` when the scroll ends or nears the top.
     */
    protected scrollShift = 0;
    protected scrollDirection = 0;
    protected lastScrollTop = 0;
    protected touching = false;
    protected scrollIdleTimeoutId: ReturnType<typeof setTimeout> | undefined;
    protected readonly touchListener = (event: TouchEvent): void => {
        this.touching = event.touches.length > 0;
        if (!this.touching && this.scrollDirection !== 0) {
            this.armScrollIdle();
        }
    };

    constructor(options: TranscriptVirtualListOptions) {
        this.scrollHost = options.scrollHost;
        this.defaultItemHeight = options.defaultItemHeight ?? TRANSCRIPT_VIRTUAL_DEFAULT_ITEM_HEIGHT;
        this.overscanPx = options.overscanPx ?? TRANSCRIPT_VIRTUAL_OVERSCAN_PX;
        this.renderItem = options.renderItem;

        this.root = document.createElement('div');
        this.root.className = 'theia-transcript-virtual-root';

        this.headerHost = document.createElement('div');
        this.headerHost.className = 'theia-transcript-virtual-header';

        this.spacer = document.createElement('div');
        this.spacer.className = 'theia-transcript-virtual-spacer';

        this.window = document.createElement('div');
        this.window.className = `theia-transcript-virtual-window ${TRANSCRIPT_GPU_LAYER_CLASS}`;

        this.footerHost = document.createElement('div');
        this.footerHost.className = `theia-transcript-virtual-footer ${TRANSCRIPT_GPU_LAYER_CLASS}`;

        this.spacer.append(this.window, this.footerHost);
        this.root.append(this.headerHost, this.spacer);
        this.scrollHost.replaceChildren(this.root);

        this.scrollListener = () => this.onScroll();
        this.scrollHost.addEventListener('scroll', this.scrollListener, { passive: true });
        for (const type of ['touchstart', 'touchend', 'touchcancel'] as const) {
            this.scrollHost.addEventListener(type, this.touchListener, { passive: true });
        }

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.scheduleMeasure());
            this.resizeObserver.observe(this.window);
            this.resizeObserver.observe(this.footerHost);
        }

        if (typeof document !== 'undefined') {
            this.visibilityListener = () => {
                if (isTranscriptDocumentVisible() && this.pendingWhileHidden) {
                    this.pendingWhileHidden = false;
                    this.followReassertRequested = true;
                    this.scheduleUpdate();
                }
            };
            document.addEventListener('visibilitychange', this.visibilityListener);
        }
    }

    get active(): boolean {
        return !this.disposed && this.itemCount > 0;
    }

    setItemCount(count: number, resetSizes = false): void {
        this.itemCount = Math.max(0, count);
        if (resetSizes || this.sizes.length !== count) {
            this.sizes = Array.from({ length: count }, (_, index) => resetSizes ? 0 : this.sizes[index] ?? 0);
            this.offsetsDirty = true;
            this.measureRequested = true;
        }
        this.followReassertRequested = true;
        this.scheduleUpdate();
    }

    /**
     * Prepends `addedCount` older items at the top of the list (upward infinite scroll) without
     * unmounting currently visible rows or losing the reader's viewport position.
     */
    prependItems(addedCount: number): void {
        if (this.disposed || addedCount <= 0) {
            return;
        }
        this.settleScrollShift();
        this.heldRow = undefined;
        this.itemCount += addedCount;
        this.sizes = [...Array.from({ length: addedCount }, () => 0), ...this.sizes];
        const shifted = new Map<number, HTMLElement>();
        for (const [index, row] of this.mounted) {
            const nextIndex = index + addedCount;
            row.setAttribute('data-virtual-index', String(nextIndex));
            shifted.set(nextIndex, row);
        }
        this.mounted.clear();
        for (const [index, row] of shifted) {
            this.mounted.set(index, row);
        }
        this.offsets = buildVirtualListOffsets(this.sizes, this.defaultItemHeight);
        this.offsetsDirty = false;
        const estimatedAddedPx = addedCount * this.defaultItemHeight;
        const totalHeight = this.offsets[this.offsets.length - 1] ?? 0;
        this.spacer.style.height = `${totalHeight + this.footerHeight}px`;
        getTranscriptScrollController(this.scrollHost)?.markProgrammaticScroll();
        this.scrollHost.scrollTop += estimatedAddedPx;
        this.lastScrollTop = this.scrollHost.scrollTop;
        this.measureRequested = true;
        this.update();
    }

    setHeader(children: readonly HTMLElement[]): void {
        const currentChildren = this.headerHost.children;
        if (children.length === currentChildren.length
            && children.every((child, index) => currentChildren[index] === child)) {
            return;
        }
        const before = this.headerHost.offsetHeight || 0;
        this.headerHost.replaceChildren(...children);
        const delta = (this.headerHost.offsetHeight || 0) - before;
        // The header sits above the rows: when it comes or goes, the row the reader is on must not move.
        if (delta !== 0 && this.scrollHost.scrollTop >= before && !getTranscriptScrollController(this.scrollHost)?.shouldFollowTail()) {
            getTranscriptScrollController(this.scrollHost)?.markProgrammaticScroll();
            this.scrollHost.scrollTop += delta;
            this.lastScrollTop = this.scrollHost.scrollTop;
        }
    }

    setFooter(children: readonly HTMLElement[]): void {
        // Streaming patches refresh the footer on every tick. Most agent-tail updates have no
        // footer at all, so avoid replaceChildren() and its follow-up measurement/layout work
        // when the footer node set is already identical.
        const currentChildren = this.footerHost.children;
        if (children.length === currentChildren.length
            && children.every((child, index) => currentChildren[index] === child)) {
            return;
        }
        this.footerHost.replaceChildren(...children);
        this.measureRequested = true;
        this.followReassertRequested = true;
        this.scheduleUpdate();
    }

    scrollToEnd(): void {
        this.settleScrollShift();
        this.heldRow = undefined;
        if (this.offsetsDirty || this.offsets.length !== this.sizes.length + 1) {
            this.offsets = buildVirtualListOffsets(this.sizes, this.defaultItemHeight);
            this.offsetsDirty = false;
        }
        const estimatedHeight = this.offsets[this.offsets.length - 1] ?? 0;
        if (estimatedHeight > 0) {
            this.spacer.style.height = `${estimatedHeight + this.footerHeight}px`;
        }
        getTranscriptScrollController(this.scrollHost)?.markProgrammaticScroll();
        this.scrollHost.scrollTop = this.scrollHost.scrollHeight;
    }

    scrollToIndex(index: number, contextPx = 64): void {
        this.settleScrollShift();
        if (this.offsetsDirty || this.offsets.length !== this.sizes.length + 1) {
            this.offsets = buildVirtualListOffsets(this.sizes, this.defaultItemHeight);
            this.offsetsDirty = false;
        }
        const safeIndex = Math.max(0, Math.min(index, Math.max(0, this.itemCount - 1)));
        // A list that was just mounted has no height yet: without it the browser clamps the scroll to the top.
        this.syncSpacerHeight();
        this.holdRow(safeIndex, contextPx);
        if (this.shouldPauseBackgroundWork()) {
            this.scheduleUpdate();
            return;
        }
        if (contextPx < 0) {
            // The position is inside the row, maybe far below its estimated height: mount and measure the row itself first,
            // or the window would open past it and its real height would never be known.
            this.holdRow(safeIndex, 0);
            this.update();
            if (this.collectMeasurements(this.scrollHost.scrollTop).changed) {
                this.applyOffsets();
            }
            this.holdRow(safeIndex, contextPx);
        }
        // Mount and measure the rows around the target now, so the first paint is already the final position.
        for (let pass = 0; pass < SCROLL_TO_INDEX_MAX_PASSES; pass++) {
            this.update();
            if (!this.collectMeasurements(this.scrollHost.scrollTop).changed) {
                break;
            }
            this.applyOffsets();
            this.holdRow(safeIndex, contextPx);
        }
        const held = this.heldRow;
        const rowTop = this.rowScrollTop(safeIndex);
        if (held && rowTop - held.scrollTop !== contextPx) {
            // Too close to an edge to sit there: stay where it landed when more content arrives.
            this.heldRow = { ...held, contextPx: rowTop - held.scrollTop };
        }
    }

    /** Scroll offset of the top of row `index`, below the header (the "older messages" loader). */
    protected rowScrollTop(index: number): number {
        return (this.headerHost.offsetHeight || 0) + (this.offsets[index] ?? index * this.defaultItemHeight);
    }

    protected holdRow(index: number, contextPx: number): void {
        getTranscriptScrollController(this.scrollHost)?.markProgrammaticScroll();
        this.scrollHost.scrollTop = Math.max(0, this.rowScrollTop(index) - contextPx);
        this.heldRow = { index, contextPx, scrollTop: this.scrollHost.scrollTop };
    }

    protected applyOffsets(): void {
        this.offsets = buildVirtualListOffsets(this.sizes, this.defaultItemHeight);
        this.offsetsDirty = false;
        this.syncSpacerHeight();
    }

    protected syncSpacerHeight(): void {
        this.spacer.style.height = `${(this.offsets[this.offsets.length - 1] ?? 0) + this.footerHeight - this.scrollShift}px`;
    }

    protected onScroll(): void {
        const scrollTop = this.scrollHost.scrollTop;
        if (scrollTop !== this.lastScrollTop) {
            this.scrollDirection = Math.sign(scrollTop - this.lastScrollTop);
            this.lastScrollTop = scrollTop;
        }
        this.armScrollIdle();
        this.scheduleUpdate();
    }

    protected armScrollIdle(): void {
        if (this.scrollIdleTimeoutId !== undefined) {
            clearTimeout(this.scrollIdleTimeoutId);
        }
        this.scrollIdleTimeoutId = setTimeout(() => {
            this.scrollIdleTimeoutId = undefined;
            if (!this.disposed && !this.touching) {
                this.scrollDirection = 0;
                this.settleScrollShift();
            }
        }, TRANSCRIPT_VIRTUAL_SCROLL_IDLE_MS);
    }

    /** Moves {@link scrollShift} into `scrollTop`, in one step: nothing moves on screen. */
    protected settleScrollShift(): void {
        const shift = this.scrollShift;
        if (shift === 0) {
            return;
        }
        this.scrollShift = 0;
        const scrollTop = this.scrollHost.scrollTop;
        const firstMounted = Math.min(...this.mounted.keys());
        this.syncSpacerHeight();
        if (Number.isFinite(firstMounted)) {
            this.window.style.transform = formatTranscriptGpuLayerTransform(this.offsets[firstMounted] ?? 0);
        }
        this.footerHost.style.transform = formatTranscriptGpuLayerTransform(this.offsets[this.offsets.length - 1] ?? 0);
        getTranscriptScrollController(this.scrollHost)?.markProgrammaticScroll();
        this.scrollHost.scrollTop = scrollTop + shift;
        this.lastScrollTop = this.scrollHost.scrollTop;
    }

    /**
     * Measures the rows a scroll just brought in, before they are painted, and keeps the rows the reader already sees
     * where they are. Without it a row is painted by estimate and corrected one frame later: a flash.
     */
    protected settleMountedRows(alreadyMounted: ReadonlySet<number>): boolean {
        const view = this.scrollHost.scrollTop + this.scrollShift;
        let anchor: number | undefined;
        for (const index of alreadyMounted) {
            if (this.mounted.has(index) && (this.offsets[index + 1] ?? 0) > view && (anchor === undefined || index < anchor)) {
                anchor = index;
            }
        }
        if (anchor === undefined) {
            // Nothing on screen survived (a long jump): keep the row at the top of the viewport.
            anchor = Math.max(0, this.offsets.findIndex(offset => offset > view) - 1);
        }
        const before = this.offsets[anchor] ?? 0;
        if (!this.collectMeasurements(view).changed) {
            return false;
        }
        this.offsets = buildVirtualListOffsets(this.sizes, this.defaultItemHeight);
        this.offsetsDirty = false;
        this.scrollShift += (this.offsets[anchor] ?? 0) - before;
        return true;
    }

    isNearBottom(thresholdPx = TRANSCRIPT_SCROLL_TO_BOTTOM_NEAR_BOTTOM_PX): boolean {
        const distance = this.scrollHost.scrollHeight - this.scrollHost.scrollTop - this.scrollHost.clientHeight;
        return distance <= thresholdPx;
    }

    findRowByAttribute(attr: string, value: string): HTMLElement | undefined {
        return this.window.querySelector<HTMLElement>(`[${attr}="${CSS.escape(value)}"]`) ?? undefined;
    }

    replaceRowByAttribute(attr: string, value: string, row: HTMLElement): boolean {
        const existing = this.findRowByAttribute(attr, value);
        if (!existing) {
            return false;
        }
        const parent = existing.parentElement;
        const indexAttr = existing.getAttribute('data-virtual-index');
        existing.replaceWith(row);
        if (indexAttr !== null) {
            const index = Number(indexAttr);
            if (!Number.isNaN(index)) {
                this.mounted.set(index, row);
                row.setAttribute('data-virtual-index', String(index));
                this.scheduleMeasure();
            }
        }
        if (parent) {
            this.scheduleUpdate();
        }
        return true;
    }

    appendRow(row: HTMLElement, index: number): void {
        row.setAttribute('data-virtual-index', String(index));
        this.window.append(row);
        this.mounted.set(index, row);
        this.itemCount = Math.max(this.itemCount, index + 1);
        if (this.sizes.length < this.itemCount) {
            this.sizes = [...this.sizes, ...Array.from({ length: this.itemCount - this.sizes.length }, () => 0)];
            this.offsetsDirty = true;
        }
        this.scheduleMeasure();
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = 0;
        }
        if (this.measureRafId) {
            cancelAnimationFrame(this.measureRafId);
            this.measureRafId = 0;
        }
        if (this.measureTimeoutId !== undefined) {
            clearTimeout(this.measureTimeoutId);
            this.measureTimeoutId = undefined;
        }
        this.scrollHost.removeEventListener('scroll', this.scrollListener);
        for (const type of ['touchstart', 'touchend', 'touchcancel'] as const) {
            this.scrollHost.removeEventListener(type, this.touchListener);
        }
        if (this.scrollIdleTimeoutId !== undefined) {
            clearTimeout(this.scrollIdleTimeoutId);
            this.scrollIdleTimeoutId = undefined;
        }
        this.resizeObserver?.disconnect();
        if (this.visibilityListener) {
            document.removeEventListener('visibilitychange', this.visibilityListener);
            this.visibilityListener = undefined;
        }
        this.mounted.clear();
    }

    protected shouldPauseBackgroundWork(): boolean {
        return !isTranscriptDocumentVisible();
    }

    protected scheduleUpdate(): void {
        if (this.disposed || this.rafId) {
            return;
        }
        if (this.shouldPauseBackgroundWork()) {
            this.pendingWhileHidden = true;
            return;
        }
        this.pendingWhileHidden = false;
        this.rafId = requestAnimationFrame(() => {
            this.rafId = 0;
            this.update();
        });
    }

    /**
     * True while a streaming agent row is mounted — its height can grow every
     * token and must expand the spacer before absolute content paints over the
     * scroller-tail live-status sibling.
     */
    protected hasMountedStreamingRow(): boolean {
        for (const row of this.mounted.values()) {
            if (row.classList.contains('theia-mod-streaming')) {
                return true;
            }
        }
        return false;
    }

    /**
     * Force a measure pass on the next animation frame (clears any pending
     * throttle). Call after in-place streaming patches that grow row height.
     */
    requestMeasureImmediate(): void {
        if (this.disposed) {
            return;
        }
        if (this.shouldPauseBackgroundWork()) {
            this.measureRequested = true;
            this.pendingWhileHidden = true;
            return;
        }
        this.measureRequested = true;
        if (this.measureTimeoutId !== undefined) {
            clearTimeout(this.measureTimeoutId);
            this.measureTimeoutId = undefined;
        }
        this.lastMeasureRanAt = Date.now();
        this.scheduleUpdate();
    }

    /**
     * Throttled remeasure path used by ResizeObserver and content swaps during streaming.
     * Bursts of reflow events coalesce into one `scheduleUpdate()` per
     * `TRANSCRIPT_VIRTUAL_MEASURE_THROTTLE_MS` window, avoiding layout thrash on every
     * token delta. Scroll handling stays on its own RAF path and remains snappy.
     *
     * While a `theia-mod-streaming` row is mounted, skip the throttle so the
     * spacer keeps up with absolute-positioned content and does not overflow
     * onto the in-flow live-status row below the virtual root.
     */
    protected scheduleMeasure(): void {
        if (this.disposed) {
            return;
        }
        if (this.shouldPauseBackgroundWork()) {
            this.measureRequested = true;
            this.pendingWhileHidden = true;
            return;
        }
        this.measureRequested = true;
        if (this.hasMountedStreamingRow()) {
            this.requestMeasureImmediate();
            return;
        }
        if (this.measureTimeoutId !== undefined) {
            return;
        }
        const now = Date.now();
        const elapsed = now - this.lastMeasureRanAt;
        const delay = elapsed >= TRANSCRIPT_VIRTUAL_MEASURE_THROTTLE_MS
            ? 0
            : TRANSCRIPT_VIRTUAL_MEASURE_THROTTLE_MS - elapsed;
        this.measureTimeoutId = setTimeout(() => {
            this.measureTimeoutId = undefined;
            this.lastMeasureRanAt = Date.now();
            this.scheduleUpdate();
        }, delay);
    }

    /** The row the list was told to show, while the reader has not scrolled away from it. */
    protected heldRowInPlace(): TranscriptVirtualList['heldRow'] {
        return this.heldRow && Math.abs(this.heldRow.scrollTop - this.scrollHost.scrollTop) < 2 ? this.heldRow : undefined;
    }

    /** Less than a screen from the first row, in either the drawn or the real position. */
    protected isNearTop(): boolean {
        const scrollTop = this.scrollHost.scrollTop;
        return Math.min(scrollTop, scrollTop + this.scrollShift) < this.scrollHost.clientHeight;
    }

    /** Mounts the rows of the current position and drops the others. True when a row was mounted. */
    protected renderWindow(): boolean {
        if (this.offsetsDirty || this.offsets.length !== this.sizes.length + 1) {
            this.offsets = buildVirtualListOffsets(this.sizes, this.defaultItemHeight);
            this.offsetsDirty = false;
        }
        const viewport = this.scrollHost.clientHeight;
        const lead = this.scrollDirection === 0 ? 0 : viewport * TRANSCRIPT_VIRTUAL_SCROLL_LEAD_VIEWPORTS;
        const range = resolveVirtualListVisibleRange(
            this.scrollHost.scrollTop + this.scrollShift - (this.scrollDirection < 0 ? lead : 0),
            viewport + lead,
            this.offsets,
            this.overscanPx,
        );
        this.window.style.transform = formatTranscriptGpuLayerTransform(range.windowOffset - this.scrollShift);
        this.footerHost.style.transform = formatTranscriptGpuLayerTransform(range.totalHeight - this.scrollShift);

        let mountedNew = false;
        const nextMounted = new Set<number>();
        let previousRow: HTMLElement | undefined;
        for (let index = range.startIndex; index <= range.endIndex; index++) {
            nextMounted.add(index);
            let row = this.mounted.get(index);
            if (!row || !row.isConnected) {
                row = this.renderItem(index);
                row.setAttribute('data-virtual-index', String(index));
                this.mounted.set(index, row);
                mountedNew = true;
            }
            if (row.parentElement !== this.window) {
                const nextSibling = previousRow ? previousRow.nextSibling : this.window.firstChild;
                this.window.insertBefore(row, nextSibling);
                mountedNew = true;
            }
            previousRow = row;
        }

        for (const [index, row] of this.mounted) {
            if (!nextMounted.has(index)) {
                row.remove();
                this.mounted.delete(index);
            }
        }

        this.syncSpacerHeight();
        return mountedNew;
    }

    protected update(): void {
        if (this.disposed) {
            return;
        }
        if (this.shouldPauseBackgroundWork()) {
            this.pendingWhileHidden = true;
            return;
        }
        this.pendingWhileHidden = false;
        if (this.scrollShift !== 0 && this.isNearTop()) {
            // The first rows sit above the scrollable area by `scrollShift`: make them reachable before the reader gets there.
            this.settleScrollShift();
        }
        const seen = new Set(this.mounted.keys());
        const mountedNew = this.renderWindow();
        // A list told to show a row, or glued to the end, places itself by that; everything else keeps the reader's rows still.
        if (seen.size > 0 && !this.heldRowInPlace() && !getTranscriptScrollController(this.scrollHost)?.shouldFollowTail()) {
            for (let pass = 0; mountedNew && pass < SCROLL_TO_INDEX_MAX_PASSES && this.settleMountedRows(seen); pass++) {
                this.renderWindow();
            }
        }
        if (this.scrollDirection === 0) {
            this.settleScrollShift();
        }
        // Consume here, past the pause guard, so a deferred update still re-asserts.
        const reassertFollow = this.followReassertRequested;
        this.followReassertRequested = false;
        // Re-assert the glue, but ONLY for content-driven updates. Resizing the spacer changes
        // the scrollable range without moving the viewport, so a reader who never detached can
        // be stranded away from the live edge — the browser clamps scrollTop when a remount
        // shrinks the spacer, and `measureMounted` only chases on row-height deltas, which that
        // path does not produce.
        //
        // This MUST NOT run on scroll-driven updates: `update()` is wired to the scroll event,
        // and a follow write emits a scroll event, so re-asserting unconditionally builds a
        // self-sustaining 60fps write loop (the "already glued" guard cannot break it while
        // streaming keeps the tail moving). Strictly gated on the follow phase too: while
        // detached this would cancel a queued preserve-anchor and lose the reading position.
        if (reassertFollow) {
            const scrollController = getTranscriptScrollController(this.scrollHost);
            if (scrollController?.shouldFollowTail()) {
                scrollController.onContentChanged(this.scrollHost);
            }
        }

        // Forced layout reads only when row content may have changed — plain
        // scroll frames stay write-only and never trigger a synchronous reflow.
        // A pending measure RAF covers rows mounted afterwards too, because the
        // measure pass walks whatever is mounted when it runs.
        if (mountedNew || this.measureRequested) {
            this.measureRequested = false;
            if (!this.measureRafId) {
                this.measureRafId = requestAnimationFrame(() => {
                    this.measureRafId = 0;
                    this.measureMounted();
                });
            }
        }
    }

    /** Vertical gap between rows in the window (CSS `row-gap`). */
    protected resolveRowGap(): number {
        const view = this.window.ownerDocument?.defaultView;
        if (!view || typeof view.getComputedStyle !== 'function') {
            return 0;
        }
        const gap = parseFloat(view.getComputedStyle(this.window).rowGap);
        return Number.isFinite(gap) && gap > 0 ? gap : 0;
    }

    protected measureMounted(): void {
        if (this.disposed) {
            return;
        }
        if (this.shouldPauseBackgroundWork()) {
            this.measureRequested = true;
            this.pendingWhileHidden = true;
            return;
        }
        const scrollTop = this.scrollHost.scrollTop;
        const view = scrollTop + this.scrollShift;
        const held = this.heldRowInPlace();
        this.heldRow = held;
        const { changed, deltaAboveViewport } = this.collectMeasurements(view);
        if (!changed) {
            return;
        }
        const controller = getTranscriptScrollController(this.scrollHost);
        if (!held && deltaAboveViewport !== 0 && !controller?.shouldFollowTail() && !controller?.isPreserveAnchorPending()) {
            // A row above the reader changed height. `update()` may mount rows and shift too, so there is one correction, not
            // two: it reaches `scrollTop` at once when nothing scrolls, and when the scroll ends otherwise.
            this.scrollShift += deltaAboveViewport;
            this.update();
            return;
        }
        // Measured row heights moved: a content-driven reflow, so let update() re-assert follow.
        this.followReassertRequested = true;
        this.update();
        if (held && !getTranscriptScrollController(this.scrollHost)?.shouldFollowTail()) {
            if (this.rowScrollTop(held.index) - held.contextPx !== scrollTop) {
                this.holdRow(held.index, held.contextPx);
            }
            return;
        }
        if (deltaAboveViewport !== 0) {
            const scrollController = getTranscriptScrollController(this.scrollHost);
            // Live-edge follow wins — coalesce with render-layer follow instead of fighting delta.
            if (scrollController?.shouldFollowTail()) {
                scrollController.onContentChanged(this.scrollHost);
                return;
            }
            // Otherwise a preserve pass is already queued for this frame: it puts the reader's row back.
        }
    }

    /** Reads the height of the mounted rows and the footer into {@link sizes}; returns what moved. */
    protected collectMeasurements(scrollTop: number): { readonly changed: boolean; readonly deltaAboveViewport: number } {
        let changed = false;
        let deltaAboveViewport = 0;
        const streamingTailActive = [...this.mounted.values()].some(row =>
            row.classList.contains('theia-mod-streaming'),
        );
        // The window lays rows out with a CSS `gap`; a row's slot is its height plus that gap.
        // Leaving it out made the window taller than the spacer, so the last rows overflowed
        // onto the live-status row below the virtual root.
        const rowGap = this.resolveRowGap();
        for (const [index, row] of this.mounted) {
            // While streaming, skip already-measured historical rows so token ticks stay fast,
            // but STILL measure newly-mounted (sizes[index] === 0) historical rows so scrolling
            // up during streaming anchors deltaAboveViewport accurately with zero jump.
            if (streamingTailActive && !row.classList.contains('theia-mod-streaming') && this.sizes[index] > 0) {
                continue;
            }
            // The exact height: rounded ones add up, and every row that leaves the window above the reader moves the rest.
            const rowHeight = row.getBoundingClientRect().height;
            const height = rowHeight > 0 ? rowHeight + rowGap : 0;
            if (height > 0 && Math.abs(this.sizes[index] - height) > TRANSCRIPT_VIRTUAL_SIZE_TOLERANCE_PX) {
                // Rows fully above the viewport shift everything below them when
                // corrected; track the delta so the scroll position can be anchored.
                if ((this.offsets[index + 1] ?? 0) <= scrollTop) {
                    const previous = this.sizes[index] > 0 ? this.sizes[index] : this.defaultItemHeight;
                    deltaAboveViewport += height - previous;
                }
                this.sizes[index] = height;
                this.offsetsDirty = true;
                changed = true;
            }
        }
        const footerHeight = this.footerHost.offsetHeight;
        if (footerHeight !== this.footerHeight) {
            this.footerHeight = footerHeight;
            changed = true;
        }
        return { changed, deltaAboveViewport };
    }
}
