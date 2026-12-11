// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { installTranscriptLinkContextMenu, resolveTranscriptLinkUrl } from './qaap-transcript-link-context-menu';
import { registerTranscriptIntegratedBrowserOpener } from './qaap-transcript-link-opener';

disableImportJSDOM();

describe('transcript link context menu', () => {

    useSuiteJSDOM();

    const mountTranscriptLink = (href: string): HTMLAnchorElement => {
        document.body.innerHTML = `<div class="theia-mobile-agent-transcript"><p>See <a href="${href}">the docs</a></p></div><a id="outside" href="https://outside.example">x</a>`;
        return document.querySelector<HTMLAnchorElement>('.theia-mobile-agent-transcript a')!;
    };
    const menuLabels = (): string[] => Array.from(document.querySelectorAll('.qaap-transcript-link-menu-item')).map(item => item.textContent ?? '');

    it('resolves only http(s) links inside the transcript', () => {
        const link = mountTranscriptLink('https://example.com/docs');
        expect(resolveTranscriptLinkUrl(link)).to.equal('https://example.com/docs');
        expect(resolveTranscriptLinkUrl(document.getElementById('outside'))).to.equal(undefined);
        mountTranscriptLink('mailto:someone@example.com');
        expect(resolveTranscriptLinkUrl(document.querySelector('.theia-mobile-agent-transcript a'))).to.equal(undefined);
    });

    it('right-click offers External Browser and Copy Link, and each runs with the link URL', async () => {
        const link = mountTranscriptLink('https://example.com/docs');
        const system: string[] = [];
        const copied: string[] = [];
        const handle = installTranscriptLinkContextMenu(document, {
            openInSystemBrowser: url => system.push(url),
            copyText: async text => { copied.push(text); },
        });
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
        link.dispatchEvent(event);
        expect(event.defaultPrevented, 'the browser menu is replaced').to.equal(true);
        expect(menuLabels()).to.deep.equal(['Open in External Browser', 'Copy Link']);

        (document.querySelectorAll<HTMLButtonElement>('.qaap-transcript-link-menu-item')[1]).click();
        await Promise.resolve();
        expect(copied).to.deep.equal(['https://example.com/docs']);
        expect(document.querySelector('.qaap-transcript-link-menu'), 'a choice closes the menu').to.equal(null);

        link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        (document.querySelectorAll<HTMLButtonElement>('.qaap-transcript-link-menu-item')[0]).click();
        expect(system).to.deep.equal(['https://example.com/docs']);
        handle.dispose();
    });

    describe('left click', () => {
        const integrated: string[] = [];
        const external: string[] = [];
        let registration: { dispose(): void } | undefined;
        let handle: { dispose(): void } | undefined;
        /** `defaultPrevented` as seen after the transcript handler ran; the last listener then cancels so jsdom never navigates. */
        let preventedByTranscript = false;
        const swallowNavigation = (event: Event): void => {
            preventedByTranscript = event.defaultPrevented;
            event.preventDefault();
        };

        beforeEach(() => {
            window.addEventListener('click', swallowNavigation);
            integrated.length = 0;
            external.length = 0;
            registration = registerTranscriptIntegratedBrowserOpener(async url => { integrated.push(url); return true; });
            handle = installTranscriptLinkContextMenu(document, { openInSystemBrowser: url => external.push(url) });
        });
        afterEach(() => {
            window.removeEventListener('click', swallowNavigation);
            handle?.dispose();
            registration?.dispose();
        });

        /** Dispatches a click and reports whether the transcript handler cancelled the native navigation. */
        const click = (target: Element, init: MouseEventInit = {}): boolean => {
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
            return preventedByTranscript;
        };

        it('opens an http(s) link in the integrated browser and cancels the navigation', async () => {
            const prevented = click(mountTranscriptLink('https://example.com/docs'));
            await Promise.resolve();
            expect(prevented).to.equal(true);
            expect(integrated).to.deep.equal(['https://example.com/docs']);
            expect(external).to.deep.equal([]);
        });

        it('falls back to the external browser when there is no integrated surface', async () => {
            registration?.dispose();
            registration = registerTranscriptIntegratedBrowserOpener(async () => false);
            click(mountTranscriptLink('https://example.com/docs'));
            await Promise.resolve();
            await Promise.resolve();
            expect(external).to.deep.equal(['https://example.com/docs']);
        });

        it('leaves modifier clicks, non-http, anchor, relative and outside links alone', async () => {
            const link = mountTranscriptLink('https://example.com/docs');
            for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
                expect(click(link, init), JSON.stringify(init)).to.equal(false);
            }
            for (const href of ['mailto:someone@example.com', 'vscode://file/x', '#section', '/relative/path', 'command:foo']) {
                expect(click(mountTranscriptLink(href)), href).to.equal(false);
            }
            expect(click(document.getElementById('outside')!), 'outside the transcript').to.equal(false);
            await Promise.resolve();
            expect(integrated).to.deep.equal([]);
            expect(external).to.deep.equal([]);
        });

        it('does not take over a click another handler already claimed', async () => {
            const link = mountTranscriptLink('https://example.com/docs');
            link.addEventListener('click', event => event.preventDefault());
            click(link);
            await Promise.resolve();
            expect(integrated).to.deep.equal([]);
        });
    });

    it('leaves links outside the transcript to the browser and shows only the external and copy items', () => {
        mountTranscriptLink('https://example.com/docs');
        const handle = installTranscriptLinkContextMenu(document, {});
        const outside = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        document.getElementById('outside')!.dispatchEvent(outside);
        expect(outside.defaultPrevented).to.equal(false);
        expect(document.querySelector('.qaap-transcript-link-menu')).to.equal(null);

        document.querySelector('.theia-mobile-agent-transcript a')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        expect(menuLabels()).to.deep.equal(['Open in External Browser', 'Copy Link']);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(document.querySelector('.qaap-transcript-link-menu'), 'Escape closes it').to.equal(null);
        handle.dispose();
    });
});
