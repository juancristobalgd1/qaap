// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    attachTranscriptInfiniteScroll,
    createTranscriptOlderMessagesLoaderElement,
    TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS,
} from './qaap-transcript-infinite-scroll';
import { TranscriptVirtualList } from './qaap-transcript-virtual-list';
import { ensureTranscriptScrollController } from './qaap-transcript-scroll-controller';

describe('qaap-transcript-infinite-scroll', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
    });

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    it('renders idle, loading, and retry error loader states', () => {
        let clicks = 0;
        const idle = createTranscriptOlderMessagesLoaderElement(
            { hasOlderMessages: true, loading: false, remainingCount: 42 },
            () => { clicks++; },
        );
        expect(idle.dataset.qaapOlderLoader).to.equal('idle');
        idle.querySelector<HTMLButtonElement>(`.${TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS}`)?.click();
        expect(clicks).to.equal(1);

        const loading = createTranscriptOlderMessagesLoaderElement(
            { hasOlderMessages: true, loading: true },
            () => { clicks++; },
        );
        expect(loading.dataset.qaapOlderLoader).to.equal('loading');
        expect(loading.classList.contains('theia-mod-loading')).to.equal(true);

        const errored = createTranscriptOlderMessagesLoaderElement(
            { hasOlderMessages: true, loading: false, error: 'network down' },
            () => { clicks++; },
        );
        expect(errored.dataset.qaapOlderLoader).to.equal('error');
        errored.querySelector<HTMLButtonElement>(`.${TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS}`)?.click();
        expect(clicks).to.equal(2);
    });

    it('triggers onLoadOlder when scrolling upward near top and deduplicates in-flight calls', async () => {
        const scroller = document.createElement('div');
        document.body.append(scroller);
        let scrollTop = 900;
        Object.defineProperty(scroller, 'scrollTop', {
            configurable: true,
            get: () => scrollTop,
            set: (v: number) => { scrollTop = v; },
        });
        const originalRaf = globalThis.requestAnimationFrame;
        (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = undefined;
        try {
            let resolveLoad: (() => void) | undefined;
            let loadCalls = 0;
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => true,
                isLoading: () => false,
                onLoadOlder: () => new Promise<void>(resolve => {
                    loadCalls++;
                    resolveLoad = resolve;
                }),
                triggerTopPx: 300,
            });

            // Scrolling downward never triggers older-message loading.
            scrollTop = 1000;
            scroller.dispatchEvent(new window.Event('scroll'));
            expect(loadCalls).to.equal(0);

            // Scrolling upward into the top zone triggers exactly one load.
            scrollTop = 200;
            scroller.dispatchEvent(new window.Event('scroll'));
            expect(loadCalls).to.equal(1);

            // Further upward scrolls while in-flight are deduplicated.
            scrollTop = 100;
            scroller.dispatchEvent(new window.Event('scroll'));
            expect(loadCalls).to.equal(1);

            resolveLoad?.();
            await Promise.resolve();
            await Promise.resolve();

            // After completion, another upward scroll triggers the next chunk.
            scrollTop = 40;
            scroller.dispatchEvent(new window.Event('scroll'));
            expect(loadCalls).to.equal(2);

            disposable.dispose();
        } finally {
            (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = originalRaf;
        }
    });

    it('TranscriptVirtualList.prependItems shifts mounted indices and compensates scrollTop', () => {
        const scroller = document.createElement('div');
        document.body.append(scroller);
        let scrollTop = 400;
        Object.defineProperties(scroller, {
            scrollTop: {
                configurable: true,
                get: () => scrollTop,
                set: (v: number) => { scrollTop = Math.max(0, v); },
            },
            clientHeight: { configurable: true, value: 600 },
        });

        const list = new TranscriptVirtualList({
            scrollHost: scroller,
            defaultItemHeight: 100,
            overscanPx: 100,
            renderItem: index => {
                const row = document.createElement('div');
                row.className = 'test-row';
                row.textContent = `row-${index}`;
                return row;
            },
        });

        const header = document.createElement('div');
        header.className = 'test-header';
        list.setHeader([header]);
        expect(scroller.querySelector('.test-header')).to.equal(header);

        list.setItemCount(20);
        // Trigger synchronous prepend of 10 older items.
        list.prependItems(10);
        expect(scrollTop).to.equal(1400);

        list.dispose();
    });

    describe('a load asked for while the scroll controller is still positioning', () => {
        interface FakeScroller {
            readonly scroller: HTMLElement;
            scrollTo(top: number): void;
            setPhase(phase: string): void;
        }

        /** A scroller with settable geometry and the transcript scroll controller's phase under test control. */
        function fakeScroller(geometry: { scrollTop?: number; clientHeight?: number; scrollHeight?: number } = {}): FakeScroller {
            const scroller = document.createElement('div');
            document.body.append(scroller);
            let scrollTop = geometry.scrollTop ?? 900;
            Object.defineProperties(scroller, {
                scrollTop: { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } },
                clientHeight: { configurable: true, value: geometry.clientHeight ?? 0 },
                scrollHeight: { configurable: true, value: geometry.scrollHeight ?? 0 },
            });
            const controller = ensureTranscriptScrollController(scroller) as unknown as { currentPhase: string };
            return {
                scroller,
                scrollTo: top => {
                    scrollTop = top;
                    scroller.dispatchEvent(new window.Event('scroll'));
                },
                setPhase: phase => { controller.currentPhase = phase; },
            };
        }

        const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
        let originalRaf: typeof requestAnimationFrame | undefined;
        let originalDebug: typeof console.debug;
        let debugLines: string[];

        beforeEach(() => {
            originalRaf = globalThis.requestAnimationFrame;
            (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = undefined;
            originalDebug = console.debug;
            debugLines = [];
            console.debug = (line: string) => { debugLines.push(String(line)); };
        });

        afterEach(() => {
            (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = originalRaf;
            console.debug = originalDebug;
        });

        it('waits for a stuck phase to settle, then loads once, and logs the skip once', async () => {
            const { scroller, scrollTo, setPhase } = fakeScroller();
            setPhase('restoring');
            let loads = 0;
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => true,
                isLoading: () => false,
                onLoadOlder: () => { loads++; },
                triggerTopPx: 300,
                phaseRetryMs: 10,
                stuckPhaseMs: 10_000,
            });
            scrollTo(0);
            expect(loads, 'held back while restoring').to.equal(0);
            await wait(40);
            expect(loads, 'still restoring').to.equal(0);
            expect(debugLines.filter(line => line.includes('held back'))).to.have.length(1);

            setPhase('detached');
            await wait(40);
            expect(loads, 'loads once the phase settles, without another scroll').to.equal(1);
            disposable.dispose();
        });

        it('goes ahead when the phase never settles while the reader stays at the top', async () => {
            const { scroller, scrollTo, setPhase } = fakeScroller();
            setPhase('positioning-turn');
            let loads = 0;
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => true,
                isLoading: () => false,
                onLoadOlder: () => { loads++; },
                triggerTopPx: 300,
                phaseRetryMs: 10,
                stuckPhaseMs: 50,
            });
            scrollTo(0);
            await wait(120);
            expect(loads).to.equal(1);
            expect(debugLines.some(line => line.includes('did not settle'))).to.equal(true);
            disposable.dispose();
        });

        it('drops the held-back load when the reader scrolls back down out of the top zone', async () => {
            const { scroller, scrollTo, setPhase } = fakeScroller();
            setPhase('restoring');
            let loads = 0;
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => true,
                isLoading: () => false,
                onLoadOlder: () => { loads++; },
                triggerTopPx: 300,
                phaseRetryMs: 10,
                stuckPhaseMs: 50,
            });
            scrollTo(100);
            scrollTo(800);
            setPhase('idle');
            await wait(120);
            expect(loads).to.equal(0);
            disposable.dispose();
        });

        it('fills a viewport the messages do not overflow while older messages exist', async () => {
            const { scroller } = fakeScroller({ scrollTop: 0, clientHeight: 600, scrollHeight: 400 });
            let loads = 0;
            let hasOlder = true;
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => hasOlder,
                isLoading: () => false,
                onLoadOlder: async () => {
                    loads++;
                    if (loads === 2) {
                        hasOlder = false;
                    }
                },
                triggerTopPx: 300,
                phaseRetryMs: 10,
            });
            await wait(30);
            expect(loads, 'keeps loading while the viewport is not filled and older messages remain').to.equal(2);
            await wait(30);
            expect(loads, 'stops once nothing older is left').to.equal(2);
            disposable.dispose();
        });

        it('stops filling after a failed page (loader resolves with an error), then Retry resumes', async () => {
            const { scroller, scrollTo } = fakeScroller({ scrollTop: 0, clientHeight: 600, scrollHeight: 400 });
            let requests = 0;
            let failing = true;
            let loadError = false;
            let loading = false;
            let hasOlder = true;
            // Like loadOlderTranscriptMessages: a failure is recorded (Retry shows) and the promise resolves.
            const load = async (): Promise<void> => {
                requests++;
                loading = true;
                loadError = false;
                await wait(1);
                loading = false;
                if (failing) {
                    loadError = true;
                } else if (requests >= 3) {
                    hasOlder = false;
                }
            };
            const retry = document.createElement('button');
            retry.className = TRANSCRIPT_INFINITE_SCROLL_BUTTON_CLASS;
            scroller.append(retry);
            retry.addEventListener('click', () => { void load(); });
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => hasOlder,
                isLoading: () => loading,
                hasLoadError: () => loadError,
                onLoadOlder: load,
                triggerTopPx: 300,
                phaseRetryMs: 5,
                failureBackoffMs: 500,
            });
            await wait(80);
            expect(requests, 'one failed request, no tight loop').to.equal(1);

            // An upward scroll inside the backoff does not refetch either.
            scrollTo(10);
            scrollTo(0);
            expect(requests).to.equal(1);

            failing = false;
            retry.click();
            await wait(60);
            expect(loadError).to.equal(false);
            expect(requests, 'Retry loads, then filling resumes until nothing older is left').to.equal(3);
            disposable.dispose();
        });

        it('backs off exponentially when the callback rejects', async () => {
            const { scroller, scrollTo } = fakeScroller({ scrollTop: 900 });
            let requests = 0;
            const disposable = attachTranscriptInfiniteScroll(scroller, {
                hasOlderMessages: () => true,
                isLoading: () => false,
                onLoadOlder: async () => { requests++; throw new Error('network down'); },
                triggerTopPx: 300,
                failureBackoffMs: 40,
            });
            // Only the cooldown reads Date.now(). Let each rejection settle before advancing it.
            const realDateNow = Date.now;
            let now = realDateNow();
            try {
                Date.now = () => now;
                scrollTo(100);
                expect(requests).to.equal(1);
                for (const [index, delay] of [40, 80].entries()) {
                    await wait(0);
                    now += delay - 1;
                    scrollTo(900);
                    scrollTo(50);
                    expect(requests, `still blocked after ${delay - 1} ms`).to.equal(index + 1);
                    now++;
                    scrollTo(900);
                    scrollTo(50);
                    expect(requests, `can retry at ${delay} ms`).to.equal(index + 2);
                }
            } finally {
                Date.now = realDateNow;
                disposable.dispose();
            }
        });
    });
});
