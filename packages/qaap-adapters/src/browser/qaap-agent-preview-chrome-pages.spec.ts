// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The chrome modules touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { mountEmbeddedAgentPreviewChrome, type EmbeddedAgentPreviewChrome } from './qaap-agent-preview-chrome';
import type { QaapAgentPreviewChromePage, QaapAgentPreviewChromePagesProvider } from './qaap-agent-preview-chrome-pages';
import { QAAP_PREVIEW_BROWSING_HISTORY_STORAGE_KEY } from './qaap-preview-browsing-history';

disableImportJSDOM();

class FakePages implements QaapAgentPreviewChromePagesProvider {
    readonly activated: string[] = [];
    readonly closed: string[] = [];
    added = 0;
    pages: QaapAgentPreviewChromePage[] = [
        { id: 'primary', label: 'App', url: 'http://localhost:3000/', active: false, primary: true },
        { id: 'docs', label: 'Docs', url: 'https://docs.example/', active: true, primary: false },
    ];
    listPages(): readonly QaapAgentPreviewChromePage[] {
        return this.pages;
    }
    activatePage(id: string): void {
        this.activated.push(id);
    }
    closePage(id: string): void {
        this.closed.push(id);
        this.pages = this.pages.filter(page => page.id !== id);
    }
    canAddPage(): boolean {
        return true;
    }
    addPage(): void {
        this.added++;
    }
}

describe('qaap-agent-preview-chrome-pages', () => {
    let disableJSDOM: (() => void) | undefined;
    let restoreJsdomGaps: (() => void) | undefined;
    const mounted: EmbeddedAgentPreviewChrome[] = [];

    before(() => {
        disableJSDOM = enableJSDOM();
        restoreJsdomGaps = stubJsdomGaps();
    });

    afterEach(() => {
        mounted.splice(0).forEach(chrome => chrome.dispose());
        document.body.replaceChildren();
        try {
            window.localStorage.removeItem(QAAP_PREVIEW_BROWSING_HISTORY_STORAGE_KEY);
        } catch {
            // No storage in this environment: nothing was written.
        }
    });

    after(() => {
        restoreJsdomGaps?.();
        restoreJsdomGaps = undefined;
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    /** jsdom lacks the iframe sandbox token list and `matchMedia`; each is stubbed only when missing. */
    function stubJsdomGaps(): () => void {
        const restores: Array<() => void> = [];
        const frameProto = window.HTMLIFrameElement.prototype;
        if (!('sandbox' in frameProto)) {
            const tokens = new Set<string>();
            Object.defineProperty(frameProto, 'sandbox', {
                configurable: true,
                get: () => ({
                    add: (...names: string[]) => names.forEach(name => tokens.add(name)),
                    remove: (...names: string[]) => names.forEach(name => tokens.delete(name)),
                    contains: (name: string) => tokens.has(name),
                }),
            });
            restores.push(() => delete (frameProto as unknown as Record<string, unknown>).sandbox);
        }
        if (typeof window.matchMedia !== 'function') {
            Object.defineProperty(window, 'matchMedia', {
                configurable: true,
                value: (query: string) => ({
                    matches: false,
                    media: query,
                    onchange: null,
                    addListener: () => undefined,
                    removeListener: () => undefined,
                    addEventListener: () => undefined,
                    removeEventListener: () => undefined,
                    dispatchEvent: () => false,
                }),
            });
            restores.push(() => delete (window as unknown as Record<string, unknown>).matchMedia);
        }
        return () => restores.forEach(restore => restore());
    }

    /** Mounts an empty preview chrome with `provider` and opens its URL menu. */
    function openMenu(provider: QaapAgentPreviewChromePagesProvider): EmbeddedAgentPreviewChrome {
        const host = document.createElement('div');
        document.body.append(host);
        // about:blank records no history visit, so the history fixtures stay as the test writes them.
        const chrome = mountEmbeddedAgentPreviewChrome(host, { url: 'about:blank', historyScope: 'p1' });
        mounted.push(chrome);
        chrome.setPagesProvider?.(provider);
        chrome.controller.openHistoryPopover(chrome.root.querySelector<HTMLElement>('.theia-mini-browser-url-field')!);
        return chrome;
    }

    it('lists "New tab" first, then the open tabs with the active one marked', () => {
        const chrome = openMenu(new FakePages());
        const list = chrome.root.querySelector<HTMLElement>('.qaap-agent-preview-history-list')!;

        const first = list.querySelector<HTMLButtonElement>('.qaap-agent-preview-history-item')!;
        expect(first.classList.contains('qaap-agent-preview-history-new-page')).to.equal(true);
        expect(first.disabled).to.equal(false);
        expect(Array.from(list.querySelectorAll('.qaap-agent-preview-history-section-title')).map(title => title.textContent)).to.deep.equal(['Open tabs']);
        const active = list.querySelector<HTMLElement>('.theia-mod-active')!;
        expect(active.getAttribute('aria-label')).to.equal('Docs');
        expect(active.getAttribute('aria-selected')).to.equal('true');
        // The project preview page has no x; only the extra tab does.
        expect(list.querySelectorAll('.qaap-agent-preview-history-row-remove')).to.have.length(1);
    });

    it('closes an open tab from its x and keeps the menu open', () => {
        const pages = new FakePages();
        const chrome = openMenu(pages);

        chrome.root.querySelector<HTMLButtonElement>('button[aria-label="Close tab: Docs"]')!.click();

        expect(pages.closed).to.deep.equal(['docs']);
        expect(chrome.root.classList.contains('qaap-mod-history-open')).to.equal(true);
        expect(chrome.root.querySelector('button[aria-label="Close tab: Docs"]')).to.equal(null);
    });

    it('adds a tab from "New tab" and closes the menu', () => {
        const pages = new FakePages();
        const chrome = openMenu(pages);

        chrome.root.querySelector<HTMLButtonElement>('.qaap-agent-preview-history-new-page')!.click();

        expect(pages.added).to.equal(1);
        expect(chrome.root.classList.contains('qaap-mod-history-open')).to.equal(false);
    });

    it('removes one history entry from its x without navigating', () => {
        const now = Date.now();
        window.localStorage.setItem(QAAP_PREVIEW_BROWSING_HISTORY_STORAGE_KEY, JSON.stringify([
            { url: 'https://a.example/', title: 'Alpha', visitedAt: now, scope: 'p1' },
            { url: 'https://b.example/', title: 'Beta', visitedAt: now, scope: 'p1' },
        ]));
        const pages = new FakePages();
        const chrome = openMenu(pages);

        chrome.root.querySelector<HTMLButtonElement>('button[aria-label="Remove from history: Alpha"]')!.click();

        const stored = JSON.parse(window.localStorage.getItem(QAAP_PREVIEW_BROWSING_HISTORY_STORAGE_KEY)!) as Array<{ url: string }>;
        expect(stored.map(entry => entry.url)).to.deep.equal(['https://b.example/']);
        expect(chrome.root.querySelector('button[aria-label="Remove from history: Alpha"]')).to.equal(null);
        expect(chrome.root.querySelector('button[aria-label="Remove from history: Beta"]')).to.not.equal(null);
        expect(pages.activated).to.deep.equal([]);
        expect(chrome.root.classList.contains('qaap-mod-history-open')).to.equal(true);
    });
});
