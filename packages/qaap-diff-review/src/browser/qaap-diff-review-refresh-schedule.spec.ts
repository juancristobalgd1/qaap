// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QaapDiffReviewWidget } from './qaap-diff-review-widget';

disableJSDOM();

interface ScheduleProbe {
    isDisposed: boolean;
    showing: boolean;
    reads: number;
    refreshDeferred: boolean;
    pendingChangesRead: AbortController | undefined;
    isShowing(): boolean;
    refresh(): Promise<void>;
    scheduleRefresh(): void;
    runDeferredRefresh(): void;
    releaseChangesRead(read: AbortController): void;
    changesRequestTimeoutMs: number;
    readUncommittedTaskFileCount(root: string, files: readonly { path: string }[], signal: AbortSignal): Promise<number | undefined>;
}

describe('QaapDiffReviewWidget refresh scheduling', () => {

    let previousWindow: unknown;
    let timers: Array<(() => void) | undefined>;

    beforeEach(() => {
        previousWindow = (globalThis as { window?: unknown }).window;
        timers = [];
        (globalThis as { window?: unknown }).window = {
            setTimeout: (callback: () => void) => timers.push(callback),
            clearTimeout: (id: number) => { timers[id - 1] = undefined; },
        };
    });

    afterEach(() => {
        (globalThis as { window?: unknown }).window = previousWindow;
    });

    const elapse = (): void => timers.splice(0).forEach(timer => timer?.());

    const probe = (): ScheduleProbe => {
        const widget = Object.create(QaapDiffReviewWidget.prototype) as ScheduleProbe;
        Object.defineProperty(widget, 'isDisposed', { value: false });
        return Object.assign(widget, {
            showing: true,
            reads: 0,
            isShowing(this: ScheduleProbe): boolean { return this.showing; },
            async refresh(this: ScheduleProbe): Promise<void> { this.reads++; },
        });
    };

    it('does not read while hidden, and reads once when shown again', () => {
        const widget = probe();
        widget.showing = false;
        for (let burst = 0; burst < 500; burst++) {
            widget.scheduleRefresh();
        }
        elapse();
        widget.runDeferredRefresh();
        elapse();
        expect(widget.reads).to.equal(0);
        widget.showing = true;
        widget.runDeferredRefresh();
        widget.runDeferredRefresh();
        elapse();
        expect(widget.reads).to.equal(1);
    });

    it('lets the running read finish instead of replacing it, then reads once more', () => {
        const widget = probe();
        const running = new AbortController();
        widget.pendingChangesRead = running;
        for (let change = 0; change < 20; change++) {
            widget.scheduleRefresh();
            elapse();
        }
        expect(widget.reads).to.equal(0);
        widget.releaseChangesRead(running);
        widget.releaseChangesRead(running);
        elapse();
        expect(widget.reads).to.equal(1);
        expect(running.signal.aborted).to.equal(false);
    });

    it('gives up on a hung task file count, so it cannot hold back every later refresh', async () => {
        const previousFetch = globalThis.fetch;
        (globalThis as { window?: unknown }).window = previousWindow;
        globalThis.fetch = (() => new Promise(() => { /* the backend never answers */ })) as typeof fetch;
        try {
            const widget = probe();
            widget.changesRequestTimeoutMs = 20;
            const count = widget.readUncommittedTaskFileCount('/repo', [{ path: 'a.ts' }], new AbortController().signal);
            const outcome = await Promise.race([count, new Promise(resolve => setTimeout(() => resolve('still waiting'), 1000))]);
            expect(outcome).to.equal(undefined);
        } finally {
            globalThis.fetch = previousFetch;
        }
    });
});
