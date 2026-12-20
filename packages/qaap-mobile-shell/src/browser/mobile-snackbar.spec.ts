// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { MobileSnackbar } from './mobile-snackbar';

describe('mobile-snackbar', () => {

    let disableJSDOM: (() => void) | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        MobileSnackbar.dismiss();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('findVisibleStickyComposer skips a composer mounted under a hidden panel (the collapsed IDE chat)', () => {
        const hidden = document.createElement('div');
        hidden.className = 'theia-mobile-projects-sticky-composer';
        hidden.getClientRects = () => [] as unknown as DOMRectList;
        const visible = document.createElement('div');
        visible.className = 'theia-mobile-projects-sticky-composer';
        visible.getClientRects = () => [{}] as unknown as DOMRectList;
        document.body.append(hidden, visible);
        expect(MobileSnackbar.findVisibleStickyComposer()).to.equal(visible);
        visible.remove();
        expect(MobileSnackbar.findVisibleStickyComposer()).to.equal(undefined);
    });

    function snackbar(): HTMLElement {
        return document.querySelector<HTMLElement>('.theia-mobile-snackbar')!;
    }

    function mountComposer(top: number): HTMLElement {
        const composer = document.createElement('div');
        composer.className = 'theia-mobile-projects-sticky-composer';
        composer.getBoundingClientRect = () => ({ top } as DOMRect);
        composer.getClientRects = () => ({ length: 1 } as DOMRectList);
        document.body.append(composer);
        return composer;
    }

    it('lifts the snackbar above the visible sticky composer', () => {
        mountComposer(window.innerHeight - 140);
        MobileSnackbar.show('Task started', { actionLabel: 'Open', onAction: () => undefined });
        expect(snackbar().style.getPropertyValue(MobileSnackbar.COMPOSER_LIFT_PROPERTY)).to.equal('140px');
    });

    it('does not lift when no composer is visible', () => {
        const composer = mountComposer(window.innerHeight - 140);
        composer.hidden = true;
        MobileSnackbar.show('Task started');
        expect(snackbar().style.getPropertyValue(MobileSnackbar.COMPOSER_LIFT_PROPERTY)).to.equal('0px');
    });

    it('a loading toast stays until dismissed, unless the caller gives it a duration (then it hides itself)', () => {
        const scheduled: number[] = [];
        const original = window.setTimeout;
        window.setTimeout = ((handler: () => void, timeout?: number) => { scheduled.push(timeout ?? 0); return original(handler, timeout); }) as typeof window.setTimeout;
        try {
            MobileSnackbar.show('Working…', { kind: 'loading' });
            expect(scheduled).to.deep.equal([]);
            MobileSnackbar.show('Working…', { kind: 'loading', duration: 0 });
            expect(scheduled).to.deep.equal([]);
            MobileSnackbar.show('Moving to MacBook…', { kind: 'loading', duration: 5000 });
            expect(scheduled).to.deep.equal([5000]);
        } finally {
            window.setTimeout = original;
        }
    });

    it('a late auto-dismiss from an earlier window never cancels a timer of the current window', async () => {
        // Capture the auto-dismiss timer the toast schedules on this window.
        const firstWindow = window;
        const originalSetTimeout = firstWindow.setTimeout;
        let autoDismiss: { handler: () => void; handle: number } | undefined;
        firstWindow.setTimeout = ((handler: () => void, timeout?: number) => {
            const timerHandle = originalSetTimeout(handler, timeout);
            autoDismiss ??= { handler, handle: timerHandle };
            return timerHandle;
        }) as typeof firstWindow.setTimeout;
        try {
            MobileSnackbar.show('Task started');
        } finally {
            firstWindow.setTimeout = originalSetTimeout;
        }
        expect(autoDismiss).to.not.equal(undefined);

        // A later suite gets a fresh window whose timer handles restart and collide with the old one.
        disableJSDOM?.();
        disableJSDOM = enableJSDOM();
        expect(window).to.not.equal(firstWindow);
        let collidingTimerFired = false;
        let handle = 0;
        while (handle < autoDismiss!.handle) {
            const candidate = window.setTimeout(() => {
                if (candidate === autoDismiss!.handle) {
                    collidingTimerFired = true;
                }
            }, 20);
            handle = candidate;
        }
        expect(handle).to.equal(autoDismiss!.handle);

        // The old toast's auto-dismiss fires now, while the new window's timer is pending.
        autoDismiss!.handler();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(collidingTimerFired).to.equal(true);
    });

    describe('auto-dismiss of a timed toast', () => {
        let pending: Array<{ handler: () => void; timeout: number; cleared: boolean }>;
        let original: typeof window.setTimeout;
        let originalClear: typeof window.clearTimeout;
        let originalNow: () => number;
        let now: number;

        beforeEach(() => {
            pending = [];
            now = 1_000_000;
            original = window.setTimeout;
            originalClear = window.clearTimeout;
            originalNow = Date.now;
            Date.now = () => now;
            window.setTimeout = ((handler: () => void, timeout?: number) => {
                pending.push({ handler, timeout: timeout ?? 0, cleared: false });
                return pending.length;
            }) as typeof window.setTimeout;
            window.clearTimeout = ((handle: number) => { if (pending[handle - 1]) { pending[handle - 1].cleared = true; } }) as typeof window.clearTimeout;
        });

        afterEach(() => {
            window.setTimeout = original;
            window.clearTimeout = originalClear;
            Date.now = originalNow;
        });

        function fire(index: number): void {
            if (!pending[index].cleared) {
                pending[index].handler();
            }
        }

        it('hides after its duration, then removes the node after the fade', () => {
            MobileSnackbar.show('Moved to MacBook', { kind: 'success', duration: 5000 });
            expect(pending.map(entry => entry.timeout)).to.deep.equal([5000]);
            fire(0);
            expect(snackbar().classList.contains('theia-mod-visible')).to.equal(false);
            expect(snackbar().hidden).to.equal(false);
            fire(1);
            expect(snackbar().hidden).to.equal(true);
        });

        it('a re-shown toast restarts the countdown and the superseded timer never fires', () => {
            MobileSnackbar.show('Moved to MacBook', { kind: 'success', duration: 5000 });
            MobileSnackbar.show('Moved to MacBook', { kind: 'success', duration: 5000 });
            expect(pending.map(entry => entry.cleared)).to.deep.equal([true, false]);
            fire(0);
            expect(snackbar().classList.contains('theia-mod-visible')).to.equal(true);
            fire(1);
            expect(snackbar().classList.contains('theia-mod-visible')).to.equal(false);
        });

        it('a throttled timer does not keep the toast up once the page is visible again past the deadline', () => {
            MobileSnackbar.show('Moved to MacBook', { kind: 'success', duration: 5000 });
            now += 4000;
            document.dispatchEvent(new window.Event('visibilitychange'));
            expect(snackbar().classList.contains('theia-mod-visible')).to.equal(true);
            now += 2000;
            document.dispatchEvent(new window.Event('visibilitychange'));
            expect(snackbar().classList.contains('theia-mod-visible')).to.equal(false);
        });
    });
});
