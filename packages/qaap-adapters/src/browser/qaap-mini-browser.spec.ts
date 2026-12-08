// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { PanelLayout, Widget } from '@theia/core/lib/browser';
import type { QaapMiniBrowser } from './qaap-mini-browser';

describe('QaapMiniBrowser scheduleChromeRelayout', () => {
    let disableJSDOM: (() => void) | undefined;
    let miniBrowserCtor: typeof QaapMiniBrowser;
    let widgetType: typeof Widget;

    before(() => {
        disableJSDOM = enableJSDOM();
        if (typeof (globalThis as { DragEvent?: unknown }).DragEvent === 'undefined') {
            (globalThis as { DragEvent?: unknown }).DragEvent = window.Event;
        }
        ({ Widget: widgetType } = require('@theia/core/lib/browser') as { Widget: typeof Widget });
        ({ QaapMiniBrowser: miniBrowserCtor } = require('./qaap-mini-browser') as { QaapMiniBrowser: typeof QaapMiniBrowser });
    });

    after(() => {
        disableJSDOM?.();
    });

    it('coalesces resize requests and does not re-queue an infinite rAF loop from its own ResizeMessage', () => {
        const queued: FrameRequestCallback[] = [];
        const originalRaf = window.requestAnimationFrame;
        const originalCancel = window.cancelAnimationFrame;
        let nextId = 1;
        window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
            queued.push(cb);
            return nextId++;
        };
        window.cancelAnimationFrame = () => undefined;

        try {
            const widget = Object.create(miniBrowserCtor.prototype) as QaapMiniBrowser & {
                chromeRelayoutRafId: number;
                inChromeRelayout: boolean;
                isDisposed: boolean;
                isAttached: boolean;
                layout: PanelLayout;
                processMessage(msg: unknown): void;
            };
            widget.chromeRelayoutRafId = 0;
            widget.inChromeRelayout = false;
            Object.defineProperty(widget, 'isDisposed', { value: false, configurable: true });
            Object.defineProperty(widget, 'isAttached', { value: true, configurable: true });
            widget.layout = { widgets: [] } as unknown as PanelLayout;
            widget.processMessage = (msg: unknown) => {
                if (msg === widgetType.ResizeMessage.UnknownSize) {
                    (widget as unknown as { onResize(m: Widget.ResizeMessage): void }).onResize(widgetType.ResizeMessage.UnknownSize);
                }
            };

            // Multiple burst calls coalesce into a single rAF.
            widget.scheduleChromeRelayout();
            widget.scheduleChromeRelayout();
            widget.scheduleChromeRelayout();
            expect(queued).to.have.lengthOf(1);

            // Running that frame sends ResizeMessage to self, which invokes onResize — must NOT schedule another rAF!
            const cb = queued.shift()!;
            cb(16);
            expect(queued).to.have.lengthOf(0);
            expect(widget.chromeRelayoutRafId).to.equal(0);
            expect(widget.inChromeRelayout).to.equal(false);
        } finally {
            window.requestAnimationFrame = originalRaf;
            window.cancelAnimationFrame = originalCancel;
        }
    });
});
