// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    MobileKeyboardHelper,
    QAAP_MOBILE_KEYBOARD_OPEN_BODY_CLASS,
} from './mobile-keyboard-helper';

describe('mobile-keyboard-helper', () => {

    let disableJSDOM: (() => void) | undefined;
    let previousRequestAnimationFrame: typeof requestAnimationFrame | undefined;
    let previousCancelAnimationFrame: typeof cancelAnimationFrame | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    beforeEach(() => {
        disableJSDOM?.();
        disableJSDOM = enableJSDOM();
        document.body.innerHTML = '';
        document.body.className = '';
        document.documentElement.style.cssText = '';
        previousRequestAnimationFrame = globalThis.requestAnimationFrame;
        previousCancelAnimationFrame = globalThis.cancelAnimationFrame;
        const raf = (cb: FrameRequestCallback): number => {
            cb(0);
            return 1;
        };
        (global as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame = raf;
        (global as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame = () => undefined;
        (global as unknown as { window: Window }).window.requestAnimationFrame = raf;
        window.cancelAnimationFrame = () => undefined;
    });

    afterEach(() => {
        if (previousRequestAnimationFrame) {
            globalThis.requestAnimationFrame = previousRequestAnimationFrame;
            window.requestAnimationFrame = previousRequestAnimationFrame;
        } else {
            delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame;
            delete (window as Partial<Window>).requestAnimationFrame;
        }
        if (previousCancelAnimationFrame) {
            globalThis.cancelAnimationFrame = previousCancelAnimationFrame;
            window.cancelAnimationFrame = previousCancelAnimationFrame;
        } else {
            delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame;
            delete (window as Partial<Window>).cancelAnimationFrame;
        }
    });

    it('marks shell and body while the keyboard inset is active', () => {
        const shell = document.createElement('div');
        document.body.appendChild(shell);

        const innerHeight = 800;
        Object.defineProperty(window, 'innerHeight', {
            configurable: true,
            value: innerHeight,
        });
        const visualViewport = {
            height: innerHeight - 300,
            offsetTop: 0,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        };
        Object.defineProperty(window, 'visualViewport', {
            configurable: true,
            value: visualViewport,
        });

        const helper = new MobileKeyboardHelper(shell);
        helper.install();

        expect(shell.classList.contains('theia-mod-mobile-keyboard-open')).to.equal(true);
        expect(document.body.classList.contains(QAAP_MOBILE_KEYBOARD_OPEN_BODY_CLASS)).to.equal(true);
        expect(document.documentElement.style.getPropertyValue('--theia-mobile-keyboard-inset')).to.equal('300px');

        helper.dispose();

        expect(shell.classList.contains('theia-mod-mobile-keyboard-open')).to.equal(false);
        expect(document.body.classList.contains(QAAP_MOBILE_KEYBOARD_OPEN_BODY_CLASS)).to.equal(false);
        expect(document.documentElement.style.getPropertyValue('--theia-mobile-keyboard-inset')).to.equal('');
    });

    describe('on iOS (numbers measured on an iPhone with iOS 26.2, installed web app)', () => {
        let scrolls: number;
        let textarea: HTMLTextAreaElement;
        let viewport: { height: number; offsetTop: number; scale: number };
        let onViewport: (() => void) | undefined;
        const inset = (): string => document.documentElement.style.getPropertyValue('--theia-mobile-keyboard-inset');

        function start(ios = true, scrollHeight = 812, narrow = true): MobileKeyboardHelper {
            // Runs the frame at once and reports none pending, so every later update is scheduled too.
            const raf = (callback: FrameRequestCallback): number => { callback(0); return 0; };
            globalThis.requestAnimationFrame = raf;
            window.requestAnimationFrame = raf;
            const root = document.documentElement;
            Object.defineProperty(root, 'clientHeight', { configurable: true, value: 812 });
            Object.defineProperty(root, 'scrollHeight', { configurable: true, value: scrollHeight });
            (global as unknown as { CSS: unknown }).CSS = { supports: (name: string) => ios && name === '-webkit-touch-callout' };
            // The narrow-viewport breakpoint of the shell (jsdom has no media queries).
            window.matchMedia = ((query: string) => ({ matches: narrow, media: query })) as unknown as typeof window.matchMedia;
            viewport = { height: 812, offsetTop: 0, scale: 1 };
            Object.defineProperty(window, 'visualViewport', {
                configurable: true,
                value: Object.assign(viewport, {
                    addEventListener: (type: string, listener: () => void) => { onViewport = type === 'resize' ? listener : onViewport; },
                    removeEventListener: () => undefined,
                }),
            });
            scrolls = 0;
            // As WebKit does, scrolling the page to the top also brings the visual viewport back.
            window.scrollTo = (() => { scrolls++; viewport.offsetTop = 0; setScroll(0); }) as typeof window.scrollTo;
            setScroll(0);
            const shell = document.createElement('div');
            textarea = document.createElement('textarea');
            document.body.append(shell, textarea);
            const helper = new MobileKeyboardHelper(shell);
            helper.install();
            return helper;
        }

        function setScroll(y: number): void {
            Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
        }

        /** What iOS reports: the visible height, and the page scrolled up by `offset`. */
        function report(height: number, innerHeight: number, offset: number): void {
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
            viewport.height = height;
            viewport.offsetTop = offset;
            setScroll(offset);
            onViewport!();
        }

        afterEach(() => {
            delete (global as unknown as { CSS?: unknown }).CSS;
        });

        it('lifts by all that the keyboard and its floating bar cover, and brings the page back to the top', () => {
            const helper = start();
            textarea.focus();
            report(409, 549, 263);
            expect(inset()).to.equal('403px');
            expect(window.scrollY).to.equal(0);
            helper.dispose();
        });

        it('lifts above the bar alone (hardware keyboard)', () => {
            const helper = start();
            textarea.focus();
            report(744, 744, 68);
            expect(inset()).to.equal('68px');
            expect(window.scrollY).to.equal(0);
            helper.dispose();
        });

        it('goes back to normal when the field loses the focus', () => {
            const helper = start();
            textarea.focus();
            report(409, 549, 263);
            textarea.blur();
            report(812, 812, 0);
            expect(inset()).to.equal('');
            helper.dispose();
        });

        it('leaves a page the user zoomed alone', () => {
            const helper = start();
            textarea.focus();
            viewport.scale = 2;
            report(406, 406, 100);
            expect(inset()).to.equal('');
            expect(scrolls).to.equal(0);
            helper.dispose();
        });

        it('never scrolls a page that scrolls by itself, nor loops when iOS insists', () => {
            const long = start(true, 3000);
            textarea.focus();
            report(409, 549, 263);
            expect(scrolls).to.equal(0);
            long.dispose();
            const helper = start();
            textarea.focus();
            for (let index = 0; index < 50; index++) {
                report(409, 549, 263);
            }
            expect(scrolls).to.be.within(1, 6);
            helper.dispose();
        });

        it('looks once more when the scroll animation of iOS ends without a viewport event', async function (): Promise<void> {
            this.timeout(4000);
            const helper = start();
            textarea.focus();
            report(409, 549, 263);
            setScroll(31);
            for (const deadline = Date.now() + 3000; window.scrollY !== 0 && Date.now() < deadline;) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(window.scrollY).to.equal(0);
            helper.dispose();
        });

        it('does not change other platforms: there the page offset still counts', () => {
            const helper = start(false);
            textarea.focus();
            report(500, 812, 0);
            expect(inset()).to.equal('312px');
            expect(scrolls).to.equal(0);
            helper.dispose();
        });

        describe('Work Hub composer pin', () => {

            function composerField(): HTMLTextAreaElement {
                const field = document.createElement('textarea');
                field.className = 'theia-mobile-projects-sticky-composer-input';
                document.body.appendChild(field);
                return field;
            }

            function fire(type: string): void {
                document.dispatchEvent(new window.Event(type, { bubbles: true }));
            }

            it('pins the page again when WebKit scrolls it under an open composer keyboard, then stops once it is at the top', () => {
                const helper = start();
                composerField().focus();
                report(409, 549, 263);
                expect(window.scrollY).to.equal(0);
                const afterInset = scrolls;
                setScroll(31);
                viewport.offsetTop = 31;
                fire('scroll');
                expect(window.scrollY).to.equal(0);
                expect(scrolls).to.equal(afterInset + 1);
                fire('scroll');
                expect(scrolls).to.equal(afterInset + 1);
                helper.dispose();
            });

            it('pins after a composer input, when the caret moved the page', () => {
                const helper = start();
                const field = composerField();
                field.focus();
                report(409, 549, 263);
                setScroll(31);
                viewport.offsetTop = 31;
                field.dispatchEvent(new window.Event('input', { bubbles: true }));
                expect(window.scrollY).to.equal(0);
                helper.dispose();
            });

            it('does not pin while a finger is on the screen, nor right after it lifts', () => {
                const helper = start();
                composerField().focus();
                report(409, 549, 263);
                const before = scrolls;
                fire('touchstart');
                setScroll(31);
                viewport.offsetTop = 31;
                fire('scroll');
                expect(scrolls).to.equal(before);
                expect(window.scrollY).to.equal(31);
                fire('touchend');
                fire('scroll');
                expect(scrolls).to.equal(before);
                helper.dispose();
            });

            it('leaves an editor textarea alone, even one that carries the composer class', () => {
                const helper = start();
                const editor = document.createElement('div');
                editor.className = 'monaco-editor';
                const input = composerField();
                input.classList.add('inputarea');
                input.remove();
                editor.appendChild(input);
                document.body.appendChild(editor);
                input.focus();
                report(409, 549, 263);
                setScroll(31);
                viewport.offsetTop = 31;
                fire('scroll');
                expect(window.scrollY).to.equal(31);
                helper.dispose();
            });

            it('leaves a page that scrolls by itself alone', () => {
                const helper = start(true, 3000);
                composerField().focus();
                report(409, 549, 263);
                expect(window.scrollY).to.equal(263);
                fire('scroll');
                expect(window.scrollY).to.equal(263);
                helper.dispose();
            });

            it('does nothing outside the narrow layout and outside iOS', () => {
                const wide = start(true, 812, false);
                composerField().focus();
                report(409, 549, 263);
                setScroll(31);
                viewport.offsetTop = 31;
                fire('scroll');
                expect(window.scrollY).to.equal(31);
                wide.dispose();
                const desktop = start(false);
                composerField().focus();
                setScroll(31);
                viewport.offsetTop = 31;
                fire('scroll');
                expect(window.scrollY).to.equal(31);
                expect(scrolls).to.equal(0);
                desktop.dispose();
            });

            it('never loops when WebKit keeps scrolling the page', () => {
                const helper = start();
                composerField().focus();
                report(409, 549, 263);
                const before = scrolls;
                for (let index = 0; index < 50; index++) {
                    setScroll(31);
                    viewport.offsetTop = 31;
                    fire('scroll');
                }
                expect(scrolls - before).to.be.within(1, 6);
                helper.dispose();
            });

            describe('visual viewport moved over a page that is not scrolled (scrollY 0, offsetTop 47)', () => {
                const shift = (): string => document.documentElement.style.getPropertyValue('--theia-mobile-visual-viewport-shift');
                const shifted = (): boolean => document.body.classList.contains('theia-mobile-mod-visual-viewport-shift');

                /** iOS 26.2: no scroll call brings the visual viewport back. */
                function moveVisualViewport(offset: number): void {
                    report(409, 765, 0);
                    viewport.offsetTop = offset;
                    window.scrollTo = (() => { scrolls++; setScroll(0); }) as typeof window.scrollTo;
                    onViewport!();
                }

                it('moves the page down with it and leaves it there', () => {
                    const helper = start();
                    composerField().focus();
                    moveVisualViewport(47);
                    expect(shift()).to.equal('47px');
                    expect(shifted()).to.equal(true);
                    // What iOS reports next: the taller page counts as scrolled by the same amount.
                    Object.assign(viewport, { pageTop: 47 });
                    setScroll(47);
                    const before = scrolls;
                    onViewport!();
                    fire('scroll');
                    expect(shift()).to.equal('47px');
                    expect(scrolls).to.equal(before);
                    helper.dispose();
                    expect(shift()).to.equal('');
                    expect(shifted()).to.equal(false);
                });

                it('puts the page back when the field loses the focus', () => {
                    const helper = start();
                    const field = composerField();
                    field.focus();
                    moveVisualViewport(47);
                    setScroll(47);
                    field.blur();
                    expect(shift()).to.equal('');
                    expect(shifted()).to.equal(false);
                    expect(window.scrollY).to.equal(0);
                    helper.dispose();
                });

                it('never moves the page by more than the keyboard covers, nor for another field', () => {
                    const helper = start();
                    composerField().focus();
                    moveVisualViewport(900);
                    expect(shift()).to.equal('403px');
                    helper.dispose();
                    const other = start();
                    textarea.focus();
                    moveVisualViewport(47);
                    expect(shift()).to.equal('');
                    other.dispose();
                });
            });

            it('waits for an inner scroller to stop before it pins the page', async function (): Promise<void> {
                this.timeout(4000);
                const helper = start();
                composerField().focus();
                report(409, 549, 263);
                const inner = document.createElement('div');
                document.body.appendChild(inner);
                inner.dispatchEvent(new window.Event('scroll'));
                setScroll(31);
                viewport.offsetTop = 31;
                fire('scroll');
                expect(window.scrollY).to.equal(31);
                for (const deadline = Date.now() + 3000; window.scrollY !== 0 && Date.now() < deadline;) {
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                expect(window.scrollY).to.equal(0);
                helper.dispose();
            });
        });
    });

});
