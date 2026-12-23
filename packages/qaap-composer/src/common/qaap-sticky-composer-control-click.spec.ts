// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { bindStickyComposerControlClick, StickyComposerControlClickOptions } from './qaap-sticky-composer-control-click';

type TestPointerEventInit = MouseEventInit & { pointerType?: string };
type TestPointerEventConstructor = new (type: string, init?: TestPointerEventInit) => MouseEvent;

/** jsdom has no PointerEvent; this keeps the pointer type and the instanceof checks of the binder. Built per test: `MouseEvent` needs jsdom. */
function createTestPointerEvent(): TestPointerEventConstructor {
    return class extends MouseEvent {
        readonly pointerType: string;
        constructor(type: string, init: TestPointerEventInit = {}) {
            super(type, init);
            this.pointerType = init.pointerType ?? 'mouse';
        }
    };
}

describe('qaap-sticky-composer-control-click', () => {

    let disableJSDOM: (() => void) | undefined;
    let TestPointerEvent: TestPointerEventConstructor;
    const originalPointerEvent = (globalThis as unknown as { PointerEvent: unknown }).PointerEvent;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        (globalThis as unknown as { PointerEvent: unknown }).PointerEvent = originalPointerEvent;
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    beforeEach(() => {
        disableJSDOM?.();
        disableJSDOM = enableJSDOM();
        document.body.innerHTML = '';
        TestPointerEvent = createTestPointerEvent();
        (globalThis as unknown as { PointerEvent: unknown }).PointerEvent = TestPointerEvent;
        (window as unknown as { PointerEvent: unknown }).PointerEvent = TestPointerEvent;
    });

    function bind(options?: StickyComposerControlClickOptions): { button: HTMLButtonElement; calls: () => number } {
        const button = document.createElement('button');
        document.body.appendChild(button);
        let count = 0;
        bindStickyComposerControlClick(button, () => { count++; }, options);
        return { button, calls: () => count };
    }

    function pointer(button: HTMLElement, type: string, pointerType: 'touch' | 'mouse', x = 0, y = 0): void {
        button.dispatchEvent(new TestPointerEvent(type, { bubbles: true, cancelable: true, pointerType, clientX: x, clientY: y }));
    }

    function click(button: HTMLElement, detail: number): void {
        button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
    }

    it('sends once for a tap: the click that follows the pointerup does not send again', () => {
        const { button, calls } = bind({ tolerateLayoutShift: true });
        pointer(button, 'pointerdown', 'touch');
        pointer(button, 'pointerup', 'touch');
        click(button, 1);
        expect(calls()).to.equal(1);
    });

    it('still sends when the layout moves under a touch, so the touch leaves the control, and the pointerup lands', () => {
        const { button, calls } = bind({ tolerateLayoutShift: true });
        pointer(button, 'pointerdown', 'touch');
        pointer(button, 'pointerleave', 'touch');
        pointer(button, 'pointerup', 'touch');
        expect(calls()).to.equal(1);
    });

    it('cancels a touch that leaves the control when layout shifts are not tolerated', () => {
        const { button, calls } = bind();
        pointer(button, 'pointerdown', 'touch');
        pointer(button, 'pointerleave', 'touch');
        pointer(button, 'pointerup', 'touch');
        expect(calls()).to.equal(0);
    });

    it('still cancels a mouse that leaves the control, even when layout shifts are tolerated', () => {
        const { button, calls } = bind({ tolerateLayoutShift: true });
        pointer(button, 'pointerdown', 'mouse');
        pointer(button, 'pointerleave', 'mouse');
        pointer(button, 'pointerup', 'mouse');
        click(button, 1);
        expect(calls()).to.equal(0);
    });

    it('sends for a real tap whose press was lost, when layout shifts are tolerated', () => {
        const { button, calls } = bind({ tolerateLayoutShift: true });
        click(button, 1);
        expect(calls()).to.equal(1);
    });

    it('does not send for a click whose press was lost, unless layout shifts are tolerated', () => {
        const { button, calls } = bind();
        click(button, 1);
        expect(calls()).to.equal(0);
    });

    it('does not send when the finger has dragged beyond the tap radius', () => {
        const { button, calls } = bind({ tolerateLayoutShift: true });
        pointer(button, 'pointerdown', 'touch', 0, 0);
        pointer(button, 'pointermove', 'touch', 30, 0);
        pointer(button, 'pointerup', 'touch', 30, 0);
        click(button, 1);
        expect(calls()).to.equal(0);
    });

    it('keeps keyboard and assistive clicks (detail 0) working without a press', () => {
        const { button, calls } = bind({ tolerateLayoutShift: true });
        click(button, 0);
        expect(calls()).to.equal(1);
        const plain = bind();
        click(plain.button, 0);
        expect(plain.calls()).to.equal(1);
    });
});
