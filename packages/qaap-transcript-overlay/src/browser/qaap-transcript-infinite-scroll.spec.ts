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
});
