// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentPreviewChromePage } from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome-pages';
import { useSuiteAnimationFrameStub, useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    QAAP_BROWSER_TAB_HIDDEN_CLASS,
    QAAP_BROWSER_TABS_MAX_EXTRA,
    QAAP_BROWSER_TABS_STORAGE_PREFIX,
    QAAP_PRIMARY_BROWSER_TAB_ID,
    QaapTranscriptBrowserTabLabel,
    QaapTranscriptBrowserTabs,
    type QaapTranscriptBrowserTabChrome,
    type QaapTranscriptBrowserTabChromeRequest,
    type QaapTranscriptBrowserTabsBinding,
} from './qaap-transcript-browser-tabs';

interface FakeChrome extends QaapTranscriptBrowserTabChrome {
    url: string;
    title: string | undefined;
    disposed: boolean;
    readonly navigations: string[];
    readonly request: QaapTranscriptBrowserTabChromeRequest;
}

class MemoryStorage implements Storage {
    protected readonly values = new Map<string, string>();
    get length(): number {
        return this.values.size;
    }
    clear(): void {
        this.values.clear();
    }
    getItem(key: string): string | null {
        // eslint-disable-next-line no-null/no-null
        return this.values.get(key) ?? null;
    }
    key(index: number): string | null {
        // eslint-disable-next-line no-null/no-null
        return [...this.values.keys()][index] ?? null;
    }
    removeItem(key: string): void {
        this.values.delete(key);
    }
    setItem(key: string, value: string): void {
        this.values.set(key, value);
    }
}

function createBinding(chromes: FakeChrome[], primaryLabel = 'todo-app'): QaapTranscriptBrowserTabsBinding & { readonly activations: Array<FakeChrome | undefined> } {
    const activations: Array<FakeChrome | undefined> = [];
    return {
        primaryLabel,
        activations,
        onDidActivateTab: chrome => activations.push(chrome as FakeChrome | undefined),
        createChrome: (host, request) => {
            const root = host.ownerDocument.createElement('div');
            root.className = 'qaap-agent-preview-embedded';
            const input = host.ownerDocument.createElement('input');
            const field = host.ownerDocument.createElement('div');
            field.className = 'theia-mini-browser-url-field';
            field.append(input);
            const frame = host.ownerDocument.createElement('iframe');
            root.append(field, frame);
            host.replaceChildren(root);
            const chrome: FakeChrome = {
                root,
                frame,
                url: 'about:blank',
                title: undefined,
                disposed: false,
                navigations: [],
                request,
                getCurrentUrl: () => chrome.url,
                getPageTitle: () => chrome.title,
                navigate: url => {
                    chrome.url = url;
                    chrome.navigations.push(url);
                    request.onPageChange();
                },
                dispose: () => {
                    chrome.disposed = true;
                    host.replaceChildren();
                },
            };
            chromes.push(chrome);
            return chrome;
        },
    };
}

function createSurfaceHost(): HTMLElement {
    const surface = document.createElement('div');
    surface.className = 'theia-mobile-transcript-preview';
    document.body.append(surface);
    return surface;
}

/** The pages the URL field menu lists for `scopeId`: the project preview first, then the extra tabs. */
function pagesOf(tabs: QaapTranscriptBrowserTabs, scopeId: string, primaryLabel = 'todo-app'): QaapAgentPreviewChromePage[] {
    return [...tabs.pagesProvider(scopeId, { label: () => primaryLabel, url: () => undefined }).listPages()];
}

function pageLabels(tabs: QaapTranscriptBrowserTabs, scopeId: string, primaryLabel?: string): string[] {
    return pagesOf(tabs, scopeId, primaryLabel).map(page => page.label);
}

function primaryPanel(surface: HTMLElement): HTMLElement {
    return surface.querySelector<HTMLElement>(':scope > .theia-mod-primary-browser-tab')!;
}

describe('QaapTranscriptBrowserTabs', () => {

    useSuiteJSDOM();
    useSuiteAnimationFrameStub();

    let storage: MemoryStorage;

    beforeEach(() => {
        storage = new MemoryStorage();
    });

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('gives the Browser surface a primary panel that adopts what was already mounted, and no strip', () => {
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        const existing = document.createElement('div');
        surface.append(existing);

        const primary = tabs.ensureLayout(surface);

        expect(primary.classList.contains('theia-mod-primary-browser-tab')).to.equal(true);
        expect(primary.parentElement).to.equal(surface);
        expect(existing.parentElement).to.equal(primary);
        expect(tabs.ensureLayout(surface)).to.equal(primary);
        expect(surface.children).to.have.length(1);
        expect(surface.querySelector('.theia-mobile-transcript-browser-tabs')).to.equal(null);
        expect(QaapTranscriptBrowserTabs.surfaceHostOf(primary)).to.equal(surface);
        expect(QaapTranscriptBrowserTabs.surfaceHostOf(surface)).to.equal(undefined);
    });

    it('lists the project preview page first and offers a new tab once a conversation is attached', () => {
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        tabs.attach('conv-1', createSurfaceHost(), createBinding([]));
        const provider = tabs.pagesProvider('conv-1', { label: () => 'todo-app', url: () => 'http://localhost:3000/' });

        const pages = provider.listPages();
        expect(pages).to.have.length(1);
        expect(pages[0]).to.include({ id: QAAP_PRIMARY_BROWSER_TAB_ID, label: 'todo-app', url: 'http://localhost:3000/', primary: true, active: true });
        expect(provider.canAddPage()).to.equal(true);
    });

    it('adds, switches and closes extra tabs without destroying the frames it hides', async () => {
        const chromes: FakeChrome[] = [];
        const binding = createBinding(chromes);
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        tabs.attach('conv-1', surface, binding);
        const provider = tabs.pagesProvider('conv-1', { label: () => 'todo-app', url: () => undefined });

        provider.addPage();
        const first = tabs.tabs('conv-1')[0];
        expect(tabs.activeTabId('conv-1')).to.equal(first.id);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(true);
        expect(first.panel.classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(false);
        expect(pageLabels(tabs, 'conv-1')).to.deep.equal(['todo-app', 'New tab']);

        const second = tabs.addTab('conv-1', 'https://example.com/docs')!;
        expect(chromes[1].navigations).to.deep.equal(['https://example.com/docs']);
        const firstFrame = chromes[0].frame;
        tabs.activate('conv-1', QAAP_PRIMARY_BROWSER_TAB_ID);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(false);
        expect(first.panel.classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(true);
        expect(second.panel.classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(true);
        expect(firstFrame.isConnected).to.equal(true);
        expect(chromes[0].frame).to.equal(firstFrame);
        expect(binding.activations.at(-1)).to.equal(undefined);

        tabs.activate('conv-1', second.id);
        expect(binding.activations.at(-1)).to.equal(chromes[1]);
        // Closing the active tab from the menu activates its neighbour; the closed chrome goes once observers ran.
        provider.closePage(second.id);
        expect(tabs.tabs('conv-1').map(tab => tab.id)).to.deep.equal([first.id]);
        expect(tabs.activeTabId('conv-1')).to.equal(first.id);
        await Promise.resolve();
        expect(chromes[1].disposed).to.equal(true);
        expect(second.panel.isConnected).to.equal(false);

        provider.closePage(first.id);
        expect(tabs.activeTabId('conv-1')).to.equal(QAAP_PRIMARY_BROWSER_TAB_ID);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(false);
        // The project preview page cannot be closed from the menu either.
        provider.closePage(QAAP_PRIMARY_BROWSER_TAB_ID);
        expect(pageLabels(tabs, 'conv-1')).to.deep.equal(['todo-app']);
    });

    it('marks the active page and lets the menu switch to any open page', () => {
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        tabs.attach('conv-1', createSurfaceHost(), createBinding([]));
        const first = tabs.addTab('conv-1', 'https://a.example/')!;
        const second = tabs.addTab('conv-1', 'https://b.example/')!;
        const provider = tabs.pagesProvider('conv-1', { label: () => 'todo-app', url: () => undefined });

        expect(pagesOf(tabs, 'conv-1').map(page => [page.id, page.active])).to.deep.equal([
            [QAAP_PRIMARY_BROWSER_TAB_ID, false],
            [first.id, false],
            [second.id, true],
        ]);
        provider.activatePage(first.id);
        expect(pagesOf(tabs, 'conv-1').filter(page => page.active).map(page => page.id)).to.deep.equal([first.id]);
        expect(pagesOf(tabs, 'conv-1').map(page => page.label)).to.deep.equal(['todo-app', 'a.example', 'b.example']);
    });

    it(`caps extra tabs at ${QAAP_BROWSER_TABS_MAX_EXTRA} and disables "+" at the cap`, () => {
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        tabs.attach('conv-1', surface, createBinding([]));
        for (let i = 0; i < QAAP_BROWSER_TABS_MAX_EXTRA; i++) {
            expect(tabs.addTab('conv-1')).to.not.equal(undefined);
        }

        const provider = tabs.pagesProvider('conv-1', { label: () => 'todo-app', url: () => undefined });
        expect(tabs.addTab('conv-1')).to.equal(undefined);
        expect(tabs.tabs('conv-1')).to.have.length(QAAP_BROWSER_TABS_MAX_EXTRA);
        expect(provider.canAddPage()).to.equal(false);

        provider.closePage(tabs.tabs('conv-1')[0].id);
        expect(provider.canAddPage()).to.equal(true);
    });

    it('labels a tab with the page title, else the URL host, else "New tab", following navigation', () => {
        expect(QaapTranscriptBrowserTabLabel.resolve('Docs', 'https://example.com/a')).to.equal('Docs');
        expect(QaapTranscriptBrowserTabLabel.resolve(undefined, 'https://example.com:8443/a')).to.equal('example.com:8443');
        expect(QaapTranscriptBrowserTabLabel.resolve('  ', 'about:blank')).to.equal('New tab');
        expect(QaapTranscriptBrowserTabLabel.resolve(undefined, '')).to.equal('New tab');

        const chromes: FakeChrome[] = [];
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        tabs.attach('conv-1', surface, createBinding(chromes));
        const tab = tabs.addTab('conv-1')!;
        void tabs.navigateTab('conv-1', tab.id, 'https://example.com/');
        expect(pageLabels(tabs, 'conv-1')).to.deep.equal(['todo-app', 'example.com']);

        // The page loaded and its title became readable; the menu reads it on its next render.
        chromes[0].title = 'Example Domain';
        chromes[0].url = 'https://example.com/about';
        chromes[0].request.onPageChange();
        expect(pageLabels(tabs, 'conv-1')).to.deep.equal(['todo-app', 'Example Domain']);
        expect(tab.lastUrl).to.equal('https://example.com/about');
    });

    it('restores the extra tabs and the active one from sessionStorage after a reload', () => {
        const first = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        first.attach('conv-1', surface, createBinding([]));
        const a = first.addTab('conv-1', 'https://a.example/')!;
        first.addTab('conv-1', 'https://b.example/');
        first.addTab('conv-1');
        first.activate('conv-1', a.id);
        expect(JSON.parse(storage.getItem(QAAP_BROWSER_TABS_STORAGE_PREFIX + 'conv-1')!)).to.deep.equal({
            urls: ['https://a.example/', 'https://b.example/', ''],
            active: 0,
        });

        // F5: a fresh manager and a fresh surface host, same sessionStorage.
        document.body.replaceChildren();
        const chromes: FakeChrome[] = [];
        const reloaded = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const nextSurface = createSurfaceHost();
        reloaded.attach('conv-1', nextSurface, createBinding(chromes));

        expect(reloaded.tabs('conv-1').map(tab => tab.lastUrl)).to.deep.equal(['https://a.example/', 'https://b.example/', '']);
        expect(pageLabels(reloaded, 'conv-1')).to.deep.equal(['todo-app', 'a.example', 'b.example', 'New tab']);
        expect(reloaded.activeTabId('conv-1')).to.equal(reloaded.tabs('conv-1')[0].id);
        // Only the tab on screen loads now; the others load when first shown.
        expect(chromes.map(chrome => chrome.navigations)).to.deep.equal([['https://a.example/'], [], []]);
        reloaded.activate('conv-1', reloaded.tabs('conv-1')[1].id);
        expect(chromes[1].navigations).to.deep.equal(['https://b.example/']);
    });

    it('ignores corrupt or non-http saved tabs and survives a storage that throws', () => {
        storage.setItem(QAAP_BROWSER_TABS_STORAGE_PREFIX + 'conv-1', JSON.stringify({ urls: ['javascript:alert(1)', 'https://ok.example/', 7], active: 9 }));
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        tabs.attach('conv-1', createSurfaceHost(), createBinding([]));
        expect(tabs.tabs('conv-1').map(tab => tab.lastUrl)).to.deep.equal(['https://ok.example/']);
        expect(tabs.activeTabId('conv-1')).to.equal(QAAP_PRIMARY_BROWSER_TAB_ID);

        const throwing = new QaapTranscriptBrowserTabs({
            storage: () => {
                throw new Error('SecurityError');
            },
        });
        const surface = createSurfaceHost();
        throwing.attach('conv-2', surface, createBinding([]));
        expect(throwing.addTab('conv-2', 'https://x.example/')).to.not.equal(undefined);
        throwing.dispose('conv-2');
        expect(throwing.tabs('conv-2')).to.have.length(0);
    });

    it('parks a conversation\'s tabs while another one is shown and brings them back alive', () => {
        const chromes: FakeChrome[] = [];
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        tabs.attach('conv-a', surface, createBinding(chromes, 'app-a'));
        const tabA = tabs.addTab('conv-a', 'https://a.example/')!;
        const frameA = chromes[0].frame;

        tabs.attach('conv-b', surface, createBinding(chromes, 'app-b'));
        expect(surface.contains(tabA.panel)).to.equal(false);
        expect(tabA.panel.isConnected).to.equal(true);
        expect(frameA.isConnected).to.equal(true);
        expect(pageLabels(tabs, 'conv-b', 'app-b')).to.deep.equal(['app-b']);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(false);

        tabs.attach('conv-a', surface, createBinding(chromes, 'app-a'));
        expect(tabA.panel.parentElement).to.equal(surface);
        expect(chromes[0].frame).to.equal(frameA);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(true);

        // Suspending the Browser surface parks the attached tabs too.
        tabs.detach();
        expect(surface.contains(tabA.panel)).to.equal(false);
        expect(tabs.attachedScopeId).to.equal(undefined);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(false);
        expect(chromes[0].disposed).to.equal(false);
        expect(chromes[0].navigations).to.deep.equal(['https://a.example/']);
    });

    it('disposes a conversation\'s tabs for good and forgets its saved tabs', async () => {
        const chromes: FakeChrome[] = [];
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        tabs.attach('conv-1', surface, createBinding(chromes));
        tabs.addTab('conv-1', 'https://a.example/');
        tabs.addTab('conv-1', 'https://b.example/');

        tabs.dispose('conv-1');
        await Promise.resolve();

        expect(chromes.every(chrome => chrome.disposed)).to.equal(true);
        expect(tabs.tabs('conv-1')).to.have.length(0);
        expect(storage.getItem(QAAP_BROWSER_TABS_STORAGE_PREFIX + 'conv-1')).to.equal(null);
        expect(primaryPanel(surface).classList.contains(QAAP_BROWSER_TAB_HIDDEN_CLASS)).to.equal(false);
    });

    it('keeps the saved tabs when only the Work Hub panel is torn down', () => {
        const chromes: FakeChrome[] = [];
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        tabs.attach('conv-1', createSurfaceHost(), createBinding(chromes));
        tabs.addTab('conv-1', 'https://a.example/');

        tabs.disposeAll();

        expect(chromes[0].disposed).to.equal(true);
        expect(storage.getItem(QAAP_BROWSER_TABS_STORAGE_PREFIX + 'conv-1')).to.not.equal(null);
        expect(document.querySelector('.theia-mobile-transcript-browser-tabs-park')).to.equal(null);
    });

    it('opens chat links in a new tab while the project preview is active and in the active extra tab otherwise', () => {
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => storage });
        const surface = createSurfaceHost();
        tabs.attach('conv-1', surface, createBinding([]));

        // Preview active: never hijack the dev preview.
        const opened = tabs.tabForOpenUrl('conv-1')!;
        expect(tabs.tabs('conv-1')).to.have.length(1);
        expect(tabs.activeTabId('conv-1')).to.equal(opened.id);

        // Extra tab active: navigate that same tab.
        expect(tabs.tabForOpenUrl('conv-1')).to.equal(opened);
        expect(tabs.tabs('conv-1')).to.have.length(1);

        // Preview active again at the cap: reuse the last extra tab.
        for (let i = 1; i < QAAP_BROWSER_TABS_MAX_EXTRA; i++) {
            tabs.addTab('conv-1');
        }
        tabs.activate('conv-1', QAAP_PRIMARY_BROWSER_TAB_ID);
        const reused = tabs.tabForOpenUrl('conv-1')!;
        expect(tabs.tabs('conv-1')).to.have.length(QAAP_BROWSER_TABS_MAX_EXTRA);
        expect(reused).to.equal(tabs.tabs('conv-1')[QAAP_BROWSER_TABS_MAX_EXTRA - 1]);
        expect(tabs.activeTabId('conv-1')).to.equal(reused.id);
    });
});
