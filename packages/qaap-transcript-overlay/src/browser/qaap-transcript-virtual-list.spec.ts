// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { ensureTranscriptScrollController } from './qaap-transcript-scroll-controller';
import { formatTranscriptGpuLayerTransform, TRANSCRIPT_GPU_LAYER_CLASS } from '../common/qaap-transcript-gpu-compositor';
import { TranscriptVirtualList } from './qaap-transcript-virtual-list';

/** jsdom serialises a unitless zero in `translate3d()` as `0px`, as browsers do: compare the value, not the spelling. */
const transformValue = (transform: string | undefined): string | undefined => transform?.replace(/\b0px\b/g, '0');

describe('TranscriptVirtualList follow-tail after spacer thrash', () => {
    let disableJSDOM: () => void;
    let host: HTMLElement;
    let rafQueue: Array<FrameRequestCallback>;
    let originalRaf: typeof requestAnimationFrame;
    let originalCancelRaf: typeof cancelAnimationFrame;
    let originalRO: typeof ResizeObserver | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    beforeEach(() => {
        rafQueue = [];
        originalRaf = globalThis.requestAnimationFrame;
        originalCancelRaf = globalThis.cancelAnimationFrame;
        originalRO = globalThis.ResizeObserver;
        // jsdom defaults to visibilityState=prerender, which pauses virtual-list updates.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).ResizeObserver = undefined;
        globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
            rafQueue.push(cb);
            return rafQueue.length;
        };
        globalThis.cancelAnimationFrame = (id: number): void => {
            rafQueue[id - 1] = () => undefined;
        };
        host = document.createElement('div');
        Object.defineProperty(host, 'clientHeight', { configurable: true, value: 400 });
        let scrollTop = 0;
        const readScrollHeight = (): number => {
            const spacer = host.querySelector<HTMLElement>('.theia-transcript-virtual-spacer');
            return Number.parseFloat(spacer?.style.height || '0') || 0;
        };
        const clampScrollTop = (value: number): number => {
            const max = Math.max(0, readScrollHeight() - host.clientHeight);
            return Math.max(0, Math.min(value, max));
        };
        Object.defineProperty(host, 'scrollTop', {
            configurable: true,
            get: () => scrollTop,
            set: (value: number) => { scrollTop = clampScrollTop(value); },
        });
        Object.defineProperty(host, 'scrollHeight', {
            configurable: true,
            get: () => readScrollHeight(),
        });
        host.scrollTo = ((options?: ScrollToOptions | number, y?: number): void => {
            if (typeof options === 'number') {
                scrollTop = clampScrollTop(options);
                return;
            }
            if (typeof options === 'object' && options && typeof options.top === 'number') {
                scrollTop = clampScrollTop(options.top);
                return;
            }
            if (typeof y === 'number') {
                scrollTop = clampScrollTop(y);
            }
        }) as typeof host.scrollTo;
        document.body.append(host);
    });

    afterEach(() => {
        globalThis.requestAnimationFrame = originalRaf;
        globalThis.cancelAnimationFrame = originalCancelRaf;
        if (originalRO) {
            globalThis.ResizeObserver = originalRO;
        }
        host.remove();
    });

    const flushRaf = (): void => {
        const queue = rafQueue.splice(0, rafQueue.length);
        for (const cb of queue) {
            cb(performance.now());
        }
    };

    it('counts the gap between rows so the last row never overflows the spacer', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 100,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                row.getBoundingClientRect = () => ({ height: 100, width: 300, top: 0, left: 0, bottom: 100, right: 300, x: 0, y: 0, toJSON: () => ({}) });
                return row;
            },
        });
        const windowEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-window')!;
        windowEl.style.rowGap = '14px';
        list.setItemCount(3);
        flushRaf();
        list.requestMeasureImmediate();
        flushRaf();
        flushRaf();
        // Three 100px rows laid out with a 14px gap: the spacer reserves each row and its gap.
        const spacer = host.querySelector<HTMLElement>('.theia-transcript-virtual-spacer')!;
        expect(Number.parseFloat(spacer.style.height)).to.equal(3 * (100 + 14));
        list.dispose();
    });

    describe('rows taller than their estimate', () => {
        const ROW_HEIGHT = 900;
        const mount = (count: number): TranscriptVirtualList => {
            const list = new TranscriptVirtualList({
                scrollHost: host,
                defaultItemHeight: 200,
                renderItem: () => {
                    const row = document.createElement('div');
                    row.getBoundingClientRect = () => ({ height: ROW_HEIGHT, width: 300, top: 0, left: 0, bottom: ROW_HEIGHT, right: 300, x: 0, y: 0, toJSON: () => ({}) });
                    return row;
                },
            });
            ensureTranscriptScrollController(host);
            list.setItemCount(count);
            return list;
        };
        /** Where a mounted row is on screen: the window's offset, the rows before it, and the scroll. */
        const screenTop = (index: number): number => {
            const windowEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-window')!;
            const offset = Number(/translate3d\(0(?:px)?, (-?[\d.]+)px/.exec(windowEl.style.transform)?.[1] ?? 0);
            const position = [...windowEl.children].findIndex(row => row.getAttribute('data-virtual-index') === String(index));
            expect(position, `row ${index} is mounted`).to.be.at.least(0);
            return offset + position * ROW_HEIGHT - host.scrollTop;
        };
        const settle = (): void => { for (let frame = 0; frame < 6; frame++) { flushRaf(); } };
        const scrollBy = (px: number): void => {
            host.scrollTop += px;
            host.dispatchEvent(new window.Event('scroll'));
        };

        it('never paints a row the reader sees out of place while scrolling up, nor writes the scroll meanwhile', () => {
            const list = mount(40);
            list.scrollToIndex(30);
            settle();
            for (let step = 0; step < 20; step++) {
                const index = Number([...host.querySelectorAll('[data-virtual-index]')]
                    .find(row => screenTop(Number(row.getAttribute('data-virtual-index'))) + ROW_HEIGHT > 0)!.getAttribute('data-virtual-index'));
                const before = screenTop(index);
                scrollBy(-250);
                const scrollTop = host.scrollTop;
                flushRaf();
                // One frame later: the finger's 250px, and nothing else.
                expect(screenTop(index), `step ${step}`).to.equal(before + 250);
                expect(host.scrollTop, `step ${step}`).to.equal(scrollTop);
            }
            list.dispose();
        });

        it('hands the difference to the scroll when it ends, without moving the rows', async () => {
            const list = mount(40);
            list.scrollToIndex(30);
            settle();
            for (let step = 0; step < 14; step++) {
                scrollBy(-250);
                flushRaf();
            }
            const index = Number(host.querySelector('[data-virtual-index]')!.getAttribute('data-virtual-index')) + 2;
            const before = screenTop(index);
            const scrollTop = host.scrollTop;
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(host.scrollTop).to.be.greaterThan(scrollTop);
            expect(screenTop(index)).to.equal(before);
            list.dispose();
        });

        it('keeps the reader still when a row above shrinks at rest and brings unmeasured rows in', async () => {
            const list = mount(40);
            list.scrollToIndex(30);
            settle();
            for (let step = 0; step < 14; step++) {
                scrollBy(-250);
                flushRaf();
            }
            await new Promise(resolve => setTimeout(resolve, 200));
            settle();
            const rows = [...host.querySelectorAll<HTMLElement>('[data-virtual-index]')];
            const heightOf = (row: HTMLElement): number => row.getBoundingClientRect().height;
            const top = (row: HTMLElement): number => {
                const windowEl = row.parentElement!;
                const offset = Number(/translate3d\(0(?:px)?, (-?[\d.]+)px/.exec(windowEl.style.transform)?.[1] ?? 0);
                const before = [...windowEl.children].slice(0, [...windowEl.children].indexOf(row)) as HTMLElement[];
                return offset + before.reduce((sum, candidate) => sum + heightOf(candidate), 0) - host.scrollTop;
            };
            const read = rows.find(row => top(row) + heightOf(row) > 0)!;
            const above = rows[rows.indexOf(read) - 1];
            expect(above, 'a row above the reader is mounted').to.not.equal(undefined);
            const before = top(read);
            above.getBoundingClientRect = () => ({ height: 40, width: 300, top: 0, left: 0, bottom: 40, right: 300, x: 0, y: 0, toJSON: () => ({}) });
            list.requestMeasureImmediate();
            settle();
            expect(top(read)).to.equal(before);
            list.dispose();
        });

        it('reaches the first row', () => {
            const list = mount(12);
            list.scrollToIndex(11);
            settle();
            for (let step = 0; step < 80 && host.scrollTop > 0; step++) {
                scrollBy(-250);
                flushRaf();
            }
            expect(host.scrollTop).to.equal(0);
            expect(screenTop(0)).to.equal(0);
            list.dispose();
        });
    });

    it('keeps following when item count grows the spacer after a clamped shrink', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 200,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        const scroll = ensureTranscriptScrollController(host);

        list.setItemCount(3);
        flushRaf();
        scroll.jumpToLatest();
        list.scrollToEnd();
        scroll.onContentChanged(host);
        flushRaf();
        expect(host.scrollTop).to.equal(Math.max(0, host.scrollHeight - host.clientHeight));

        // Shrink the live spacer (as a remount would) and clamp the viewport to the top.
        const spacer = host.querySelector<HTMLElement>('.theia-transcript-virtual-spacer');
        expect(spacer).to.not.equal(undefined);
        spacer!.style.height = '450px';
        host.scrollTop = 0;
        expect(host.scrollTop).to.equal(0);

        // Growing the list rebuilds a tall spacer; follow-tail must chase the live edge.
        list.setItemCount(12);
        flushRaf();
        flushRaf();

        const maxScrollTop = Math.max(0, host.scrollHeight - host.clientHeight);
        expect(host.scrollHeight).to.be.at.least(12 * 200);
        expect(host.scrollTop).to.equal(maxScrollTop);

        // Simulate being stranded at the top while still following (clamp after shrink).
        host.scrollTop = 0;
        expect(host.scrollTop).to.equal(0);
        list.setItemCount(12);
        flushRaf();
        flushRaf();
        expect(host.scrollTop).to.equal(Math.max(0, host.scrollHeight - host.clientHeight));
        list.dispose();
    });

    it('re-asserts follow on content updates but never on scroll frames', () => {
        // `update()` is wired to the scroll event and a follow write emits a scroll event, so
        // re-asserting follow on every update builds a self-sustaining frame-rate write loop
        // (visible as scroll thrash + flicker while streaming). Only content-driven updates may
        // re-assert. This test exists because that loop shipped once.
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 200,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        const scroll = ensureTranscriptScrollController(host);
        list.setItemCount(4);
        flushRaf();
        scroll.jumpToLatest();

        let reasserts = 0;
        const original = scroll.onContentChanged.bind(scroll);
        scroll.onContentChanged = (scroller: HTMLElement): void => {
            reasserts++;
            original(scroller);
        };

        // Content changed -> must re-assert.
        list.setItemCount(9);
        flushRaf();
        flushRaf();
        expect(reasserts).to.be.greaterThan(0);

        // Pure scroll frames -> must not re-assert (no loop).
        const afterContent = reasserts;
        for (let i = 0; i < 5; i++) {
            host.dispatchEvent(new window.Event('scroll'));
            flushRaf();
        }
        expect(reasserts).to.equal(afterContent);
        list.dispose();
    });

    it('positions the window and footer on a GPU compositor layer', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 200,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        list.setItemCount(8);
        flushRaf();
        const windowEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-window');
        const footerEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-footer');
        expect(windowEl?.classList.contains(TRANSCRIPT_GPU_LAYER_CLASS)).to.equal(true);
        expect(footerEl?.classList.contains(TRANSCRIPT_GPU_LAYER_CLASS)).to.equal(true);
        expect(transformValue(windowEl?.style.transform)).to.equal(transformValue(formatTranscriptGpuLayerTransform(0)));
        expect(transformValue(footerEl?.style.transform)).to.equal(transformValue(formatTranscriptGpuLayerTransform(8 * 200)));
        host.scrollTop = 400;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();
        expect(windowEl?.style.transform).to.match(/^translate3d\(0(?:px)?, \d+px, 0(?:px)?\)$/);
        list.dispose();
    });

    it('windows a long thread and keeps GPU translates while scrolling', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 200,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        list.setItemCount(80);
        flushRaf();
        const windowEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-window');
        const footerEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-footer');
        expect(windowEl).to.not.equal(undefined);
        expect(host.querySelectorAll('[data-virtual-index]').length).to.be.greaterThan(0);
        expect(host.querySelectorAll('[data-virtual-index]').length).to.be.lessThan(80);

        for (const top of [0, 800, 4200, 12000]) {
            host.scrollTop = top;
            host.dispatchEvent(new window.Event('scroll'));
            flushRaf();
            expect(windowEl?.style.transform).to.match(/^translate3d\(0(?:px)?, \d+px, 0(?:px)?\)$/);
            expect(windowEl?.style.transform).to.not.include('translateY(');
            expect(transformValue(footerEl?.style.transform)).to.equal(transformValue(formatTranscriptGpuLayerTransform(80 * 200)));
            const rows = [...(windowEl?.children ?? [])] as HTMLElement[];
            expect(rows.length).to.be.greaterThan(0);
            expect(rows.every(row => /^row-\d+$/.test(row.textContent ?? ''))).to.equal(true);
        }

        list.scrollToEnd();
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();
        expect(host.scrollTop).to.equal(Math.max(0, host.scrollHeight - host.clientHeight));
        expect(windowEl?.style.transform).to.match(/^translate3d\(0(?:px)?, \d+px, 0(?:px)?\)$/);
        list.dispose();
    });

    describe('opening at a row', () => {
        const heights = new Map<number, number>();
        const createList = (): TranscriptVirtualList => {
            const list = new TranscriptVirtualList({
                scrollHost: host,
                defaultItemHeight: 200,
                renderItem: index => {
                    const row = document.createElement('div');
                    row.getBoundingClientRect = () => ({
                        height: heights.get(index) ?? 700, width: 300, top: 0, left: 0, bottom: 0, right: 300, x: 0, y: 0, toJSON: () => ({}),
                    });
                    return row;
                },
            });
            list.setItemCount(30);
            return list;
        };
        /** Distance from the top of the viewport to the top of row `index`, from the rows actually mounted above it. */
        const rowTop = (index: number): number => {
            const first = Number(host.querySelector('[data-virtual-index]')!.getAttribute('data-virtual-index'));
            const windowTop = Number(/, (\d+)px/.exec(host.querySelector<HTMLElement>('.theia-transcript-virtual-window')!.style.transform)![1]);
            let top = windowTop;
            for (let row = first; row < index; row++) {
                top += heights.get(row) ?? 700;
            }
            return top - host.scrollTop;
        };

        beforeEach(() => heights.clear());

        it('is at the row before the first frame, although the rows above are taller than the estimate', () => {
            const list = createList();
            list.scrollToIndex(20, 96);
            expect(rowTop(20)).to.equal(96);
            const scrollTop = host.scrollTop;
            for (let frame = 0; frame < 4; frame++) {
                flushRaf();
            }
            expect(host.scrollTop).to.equal(scrollTop);
            expect(rowTop(20)).to.equal(96);
            list.dispose();
        });

        it('restores an offset inside a row that starts above the viewport', () => {
            const list = createList();
            list.scrollToIndex(12, -340);
            flushRaf();
            expect(rowTop(12)).to.equal(-340);
            list.dispose();
        });

        it('restores an offset far inside a row much taller than the estimate', () => {
            heights.set(12, 3_000);
            const list = createList();
            list.scrollToIndex(12, -2_000);
            flushRaf();
            expect(rowTop(12)).to.equal(-2_000);
            list.dispose();
        });

        it('keeps the row still when a row above it grows later, until the reader scrolls', () => {
            const list = createList();
            list.scrollToIndex(20, 96);
            flushRaf();
            heights.set(19, 1_000);
            list.requestMeasureImmediate();
            flushRaf();
            flushRaf();
            expect(rowTop(20)).to.equal(96);

            host.scrollTop += 300;
            host.dispatchEvent(new window.Event('scroll'));
            flushRaf();
            flushRaf();
            const readerTop = host.scrollTop;
            heights.set(21, 900);
            list.requestMeasureImmediate();
            flushRaf();
            flushRaf();
            expect(host.scrollTop).to.equal(readerTop);
            list.dispose();
        });

        it('stays where a row near the end landed when more content arrives below it', () => {
            heights.set(29, 120);
            const list = createList();
            list.scrollToIndex(29, 96);
            flushRaf();
            const scrollTop = host.scrollTop;
            expect(scrollTop).to.equal(host.scrollHeight - host.clientHeight);
            heights.set(29, 1_500);
            list.requestMeasureImmediate();
            flushRaf();
            flushRaf();
            expect(host.scrollTop).to.equal(scrollTop);
            list.dispose();
        });
    });

    it('keeps rows in index order when the window overlaps above and below', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 100,
            overscanPx: 0,
            renderItem: index => {
                const row = document.createElement('div');
                row.setAttribute('data-row', String(index));
                if (index === 5) {
                    const button = document.createElement('button');
                    button.textContent = 'focus';
                    row.append(button);
                }
                return row;
            },
        });
        list.setItemCount(40);
        flushRaf();
        host.scrollTop = 500;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();

        const retainedRow = host.querySelector<HTMLElement>('[data-row="5"]');
        const retainedButton = retainedRow?.querySelector('button');
        expect(retainedRow).to.not.equal(null);
        retainedButton?.focus();

        const assertSorted = (): void => {
            const indices = [...host.querySelectorAll<HTMLElement>('.theia-transcript-virtual-window [data-virtual-index]')]
                .map(row => Number(row.getAttribute('data-virtual-index')));
            expect(indices).to.deep.equal([...indices].sort((a, b) => a - b));
        };

        host.scrollTop = 400;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();
        assertSorted();
        expect(host.querySelector('[data-row="5"]')).to.equal(retainedRow);
        expect(document.activeElement).to.equal(retainedButton);

        host.scrollTop = 500;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();
        assertSorted();
        expect(host.querySelector('[data-row="5"]')).to.equal(retainedRow);
        expect(document.activeElement).to.equal(retainedButton);
        list.dispose();
    });

    it('keeps row order after a non-overlapping window jump', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 100,
            overscanPx: 0,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        list.setItemCount(120);
        flushRaf();
        host.scrollTop = 5000;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();

        const indices = [...host.querySelectorAll<HTMLElement>('.theia-transcript-virtual-window [data-virtual-index]')]
            .map(row => Number(row.getAttribute('data-virtual-index')));
        expect(indices.length).to.be.greaterThan(0);
        expect(indices).to.deep.equal([...indices].sort((a, b) => a - b));
        expect(indices[0]).to.be.greaterThan(40);
        list.dispose();
    });

    it('keeps mounted nodes ordered and preserves the viewport when prepending', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 100,
            overscanPx: 0,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        list.setItemCount(60);
        flushRaf();
        host.scrollTop = 1200;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();
        const retainedRow = host.querySelector<HTMLElement>('[data-virtual-index="12"]');
        expect(retainedRow).to.not.equal(null);

        list.prependItems(3);

        const indices = [...host.querySelectorAll<HTMLElement>('.theia-transcript-virtual-window [data-virtual-index]')]
            .map(row => Number(row.getAttribute('data-virtual-index')));
        expect(indices).to.deep.equal([...indices].sort((a, b) => a - b));
        expect(host.querySelector('[data-virtual-index="15"]')).to.equal(retainedRow);
        expect(host.scrollTop).to.equal(1500);
        list.dispose();
    });

    it('does not move the reader anchor on an upward window update during streaming', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 100,
            overscanPx: 0,
            renderItem: index => {
                const row = document.createElement('div');
                row.classList.toggle('theia-mod-streaming', index === 79);
                row.textContent = `row-${index}`;
                return row;
            },
        });
        const scroll = ensureTranscriptScrollController(host);
        list.setItemCount(80);
        flushRaf();
        scroll.notifyUserDetach('reading-history');
        host.scrollTop = 3000;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();
        const anchorTop = host.scrollTop;

        host.scrollTop = 2900;
        host.dispatchEvent(new window.Event('scroll'));
        flushRaf();

        const indices = [...host.querySelectorAll<HTMLElement>('.theia-transcript-virtual-window [data-virtual-index]')]
            .map(row => Number(row.getAttribute('data-virtual-index')));
        expect(indices).to.deep.equal([...indices].sort((a, b) => a - b));
        expect(host.scrollTop).to.equal(anchorTop - 100);
        expect(scroll.shouldFollowTail()).to.equal(false);
        list.dispose();
    });

    it('does not reappend rows for an unchanged window update', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 100,
            overscanPx: 0,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        list.setItemCount(20);
        flushRaf();
        const windowEl = host.querySelector<HTMLElement>('.theia-transcript-virtual-window')!;
        const originalRows = [...windowEl.children];
        const mutations: MutationRecord[] = [];
        const observer = new MutationObserver(records => mutations.push(...records));
        observer.observe(windowEl, { childList: true });

        list.setItemCount(20);
        flushRaf();

        mutations.push(...observer.takeRecords());
        observer.disconnect();
        expect(mutations, 'an unchanged window update must not mutate childList').to.have.length(0);
        expect([...windowEl.children]).to.deep.equal(originalRows);
        list.dispose();
    });

    it('requestMeasureImmediate schedules an update without waiting for the throttle window', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            defaultItemHeight: 200,
            renderItem: index => {
                const row = document.createElement('div');
                row.className = index === 0 ? 'theia-mod-streaming' : '';
                row.textContent = `row-${index}`;
                return row;
            },
        });
        list.setItemCount(1);
        flushRaf();
        rafQueue.length = 0;
        list.requestMeasureImmediate();
        expect(rafQueue.length).to.be.greaterThan(0);
        list.dispose();
    });

    it('does not schedule layout work when the footer nodes are unchanged', () => {
        const list = new TranscriptVirtualList({
            scrollHost: host,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        const footer = document.createElement('div');
        list.setFooter([footer]);
        flushRaf();
        flushRaf();
        rafQueue.length = 0;

        list.setFooter([footer]);
        expect(rafQueue).to.have.length(0);
        list.dispose();
    });

    it('observes the footer host so in-place footer growth is measured', () => {
        const observeCalls: Element[] = [];
        const PreviousResizeObserver = globalThis.ResizeObserver;
        class MockResizeObserver {
            constructor(_callback: ResizeObserverCallback) { }
            observe(element: Element): void {
                observeCalls.push(element);
            }
            disconnect(): void { }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).ResizeObserver = MockResizeObserver;
        const list = new TranscriptVirtualList({
            scrollHost: host,
            renderItem: index => {
                const row = document.createElement('div');
                row.textContent = `row-${index}`;
                return row;
            },
        });
        const footer = document.createElement('div');
        list.setFooter([footer]);
        const footerHost = host.querySelector<HTMLElement>('.theia-transcript-virtual-footer');
        expect(footerHost).to.not.equal(undefined);
        expect(observeCalls).to.include(footerHost);
        expect(observeCalls).to.have.length(2);
        list.dispose();
        globalThis.ResizeObserver = PreviousResizeObserver;
    });
});
