// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export interface StickyComposerControlClickOptions {
    /** Runs once per press before activation (e.g. slash-menu pick-in-progress flags). */
    readonly onPressStart?: (ev: Event) => void;
    /**
     * iOS moves the layout under a finger while the keyboard closes: a touch press then leaves the control without a pointercancel,
     * and its pointerup can be lost. With this set, a touch leaving does not end the press, and a real tap whose press was lost
     * still activates once (the cooldown keeps a click that follows a pointerup from sending twice).
     */
    readonly tolerateLayoutShift?: boolean;
}

const ACTIVATION_COOLDOWN_MS = 400;

/**
 * On mobile, tapping a composer control while the textarea is focused often blurs the
 * field (dismissing the keyboard) without delivering `click`. Swallow focus-steal on
 * pointer/touch down and activate on pointerup/click — same pattern as the mobile
 * keyboard accessory bar.
 *
 * A press is only treated as a tap if the pointer stays within a small radius while the
 * touch is held. This prevents a swipe/scroll gesture that begins on a control (e.g.
 * the empty-chat quick-action slider) from accidentally filling the composer prompt.
 */
const MAX_TAP_DRAG_PX = 10;

export function bindStickyComposerControlClick(
    control: HTMLElement,
    handler: (ev: Event) => void,
    options?: StickyComposerControlClickOptions,
): void {
    let pressStartAt = 0;
    let pressStartX = 0;
    let pressStartY = 0;
    let pressed = false;
    /** The press left the control or was dragged: no click may activate it, until the next press. */
    let draggedPress = false;
    const onPressStart = (ev: Event): void => {
        ev.preventDefault();
        const point = pointerPoint(ev);
        pressStartX = point.x;
        pressStartY = point.y;
        pressed = true;
        draggedPress = false;
        if (!options?.onPressStart) {
            return;
        }
        const now = Date.now();
        if (now - pressStartAt < ACTIVATION_COOLDOWN_MS) {
            return;
        }
        pressStartAt = now;
        options.onPressStart(ev);
    };

    const swallowFocusSteal = (ev: Event): void => {
        ev.preventDefault();
    };

    const onPressMove = (ev: Event): void => {
        if (!pressed) {
            return;
        }
        const point = pointerPoint(ev);
        if (Math.hypot(point.x - pressStartX, point.y - pressStartY) > MAX_TAP_DRAG_PX) {
            pressed = false;
            draggedPress = true;
        }
    };

    const onPressCancel = (): void => {
        pressed = false;
        draggedPress = true;
    };
    const onPointerLeave = (ev: Event): void => {
        if (options?.tolerateLayoutShift && ev instanceof PointerEvent && ev.pointerType === 'touch') {
            return;
        }
        pressed = false;
        draggedPress = true;
    };

    control.addEventListener('mousedown', swallowFocusSteal);
    control.addEventListener('pointerdown', onPressStart);
    control.addEventListener('touchstart', onPressStart, { passive: false });
    control.addEventListener('pointermove', onPressMove);
    control.addEventListener('touchmove', onPressMove, { passive: true });
    control.addEventListener('pointercancel', onPressCancel);
    control.addEventListener('touchcancel', onPressCancel);
    control.addEventListener('pointerleave', onPointerLeave);

    let lastActivationAt = 0;
    const activate = (ev: Event): void => {
        const wasPressed = pressed;
        pressed = false;
        const keyboardOrProgrammaticClick = ev.type === 'click'
            && ev instanceof MouseEvent
            && ev.detail === 0;
        // A click the browser delivers is a tap that did not turn into a scroll, even when its press was lost to a layout shift.
        const lostPressTapClick = options?.tolerateLayoutShift === true
            && !draggedPress
            && ev.type === 'click'
            && ev instanceof MouseEvent
            && ev.detail > 0;
        if (!wasPressed && !keyboardOrProgrammaticClick && !lostPressTapClick) {
            return;
        }
        const now = Date.now();
        if (now - lastActivationAt < ACTIVATION_COOLDOWN_MS) {
            return;
        }
        lastActivationAt = now;
        handler(ev);
    };

    control.addEventListener('pointerup', activate);
    control.addEventListener('click', activate);
}

function pointerPoint(ev: Event): { x: number; y: number } {
    if (window.PointerEvent && ev instanceof PointerEvent) {
        return { x: ev.clientX, y: ev.clientY };
    }
    if (window.TouchEvent && ev instanceof TouchEvent) {
        const touch = ev.touches[0] ?? ev.changedTouches[0];
        if (touch) {
            return { x: touch.clientX, y: touch.clientY };
        }
    }
    if (ev instanceof MouseEvent) {
        return { x: ev.clientX, y: ev.clientY };
    }
    return { x: 0, y: 0 };
}
