// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { MobileComposerAttachHandlers } from './qaap-mobile-composer-device-attach';
import {
    dismissMobileContextAttachMenu,
    filterAttachMenuPlugins,
    pickMobileContextVariable,
    type MobileContextAttachServices,
} from './qaap-mobile-context-attach-menu';
import {
    setQaapPluginsMarketplaceEntry,
    type QaapComposerPlugin,
} from '../common/qaap-plugins-marketplace-entry';

type VariableService = Parameters<typeof pickMobileContextVariable>[1];
type QuickInput = Parameters<typeof pickMobileContextVariable>[2];

/** As `listPlugins` returns them: installed first, then the rest. */
const PLUGINS: QaapComposerPlugin[] = [
    { id: 'figma@official', name: 'Figma', description: 'Design files and prototypes', installed: true, enabled: true, iconUrl: '/qaap/api/plugins/icons/figma.png' },
    { id: 'sentry@official', name: 'Sentry', description: 'Error monitoring', installed: true, enabled: true },
    { id: 'linear@official', name: 'Linear', description: 'Issue tracking', installed: true, enabled: false },
    { id: 'stripe@official', name: 'Stripe', description: 'Payments', installed: false, enabled: false },
];

function laidOut(element: HTMLElement): void {
    element.getBoundingClientRect = (): DOMRect => ({
        x: 100, y: 600, left: 100, top: 600, width: 40, height: 30, right: 140, bottom: 630, toJSON: () => ({}),
    }) as DOMRect;
}

describe('qaap-mobile-context-attach-menu "Plugins" submenu', () => {
    let disableJSDOM: () => void;
    let anchor: HTMLButtonElement;
    let nodeAbortController: typeof AbortController;
    let nodeRequestAnimationFrame: typeof globalThis.requestAnimationFrame | undefined;
    let opened: Array<string | undefined>;
    let attached: Set<string>;
    let calls: Array<{ id: string; attached: boolean }>;
    let listPlugins: () => Promise<readonly QaapComposerPlugin[]>;
    let tryPlugin: (id: string) => Promise<void>;
    let tried: string[];

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        nodeAbortController = globalThis.AbortController;
        globalThis.AbortController = window.AbortController;
        if (typeof window.requestAnimationFrame !== 'function') {
            window.requestAnimationFrame = (callback: FrameRequestCallback): number => window.setTimeout(() => callback(Date.now()), 0);
        }
        if (typeof window.cancelAnimationFrame !== 'function') {
            window.cancelAnimationFrame = (handle: number): void => window.clearTimeout(handle);
        }
        // The menu focuses the search through the global requestAnimationFrame, which jsdom installs on `window` only.
        nodeRequestAnimationFrame = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
        anchor = document.createElement('button');
        laidOut(anchor);
        document.body.append(anchor);
        opened = [];
        attached = new Set();
        calls = [];
        tried = [];
        listPlugins = async () => PLUGINS;
        tryPlugin = async id => { tried.push(id); };
        setQaapPluginsMarketplaceEntry({
            isEnabled: () => true,
            open: view => { opened.push(view); },
            listPlugins: () => listPlugins(),
            tryPlugin: id => tryPlugin(id),
            createPluginIcon: (iconUrl, className) => {
                const icon = document.createElement(iconUrl ? 'img' : 'span');
                icon.className = iconUrl ? className : `${className} codicon codicon-extensions`;
                if (iconUrl) {
                    (icon as HTMLImageElement).src = iconUrl;
                }
                return icon;
            },
        });
    });

    afterEach(() => {
        dismissMobileContextAttachMenu();
        setQaapPluginsMarketplaceEntry(undefined);
        document.body.replaceChildren();
        globalThis.AbortController = nodeAbortController;
        globalThis.requestAnimationFrame = nodeRequestAnimationFrame as typeof globalThis.requestAnimationFrame;
        disableJSDOM();
    });

    const handlers = (): MobileComposerAttachHandlers => {
        const value: Pick<MobileComposerAttachHandlers, 'attachedPluginIds' | 'setComposerPlugin'> = {
            attachedPluginIds: () => attached,
            setComposerPlugin: (plugin, isAttached) => { calls.push({ id: plugin.id, attached: isAttached }); },
        };
        return value as MobileComposerAttachHandlers;
    };

    function openMenu(): Promise<unknown> {
        return pickMobileContextVariable(
            anchor,
            { getContextVariables: () => [] } as unknown as VariableService,
            {} as QuickInput,
            // Device attach services make the menu non-empty (the Plugins item itself needs no services).
            { fileUploadService: {}, fileService: {}, workspaceService: { opened: false, tryGetRoots: () => [] } } as unknown as MobileContextAttachServices,
            handlers(),
        );
    }

    const flush = (): Promise<void> => new Promise(resolve => window.setTimeout(resolve, 0));

    function mainItem(label: string): HTMLButtonElement | undefined {
        return Array.from(document.querySelectorAll<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-attach-menu-item'))
            .find(item => item.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-item-label')?.textContent === label);
    }

    function rowLabels(): string[] {
        return Array.from(document.querySelectorAll('.theia-mobile-skills-attach-scroll .theia-mobile-projects-sticky-composer-attach-menu-item-label'))
            .map(label => label.textContent ?? '');
    }

    /** Opens the menu and its Plugins submenu; `result` settles when the menu closes (boxed: a bare promise would be awaited). */
    async function openSubmenu(): Promise<{ result: Promise<unknown> }> {
        const result = openMenu();
        mainItem('Plugins')!.click();
        await flush();
        return { result };
    }

    it('opens a submenu with a chevron instead of the Plugins view', async () => {
        void openMenu();
        const item = mainItem('Plugins')!;
        expect(item.querySelector('.codicon-chevron-right')).to.not.equal(null);
        item.click();
        await flush();

        expect(opened).to.deep.equal([]);
        expect(document.querySelector('.theia-mobile-skills-attach-search')).to.not.equal(null);
        expect(document.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-back')).to.not.equal(null);
        expect(rowLabels()).to.deep.equal(['Figma', 'Sentry', 'Linear', 'Stripe']);
    });

    it('opens the Plugins view straight away when the entry cannot list plugins', () => {
        setQaapPluginsMarketplaceEntry({ isEnabled: () => true, open: view => { opened.push(view); } });
        void openMenu();
        const item = mainItem('Plugins')!;
        expect(item.querySelector('.codicon-chevron-right')).to.equal(null);
        item.click();

        expect(opened).to.deep.equal(['browse']);
    });

    it('filters by name and description, case-insensitively', async () => {
        await openSubmenu();
        const search = document.querySelector<HTMLInputElement>('.theia-mobile-skills-attach-search')!;
        search.value = 'FIG';
        search.dispatchEvent(new window.Event('input'));
        expect(rowLabels()).to.deep.equal(['Figma']);

        search.value = 'monitoring';
        search.dispatchEvent(new window.Event('input'));
        expect(rowLabels()).to.deep.equal(['Sentry']);
    });

    it('shows an empty state when nothing matches or nothing is installed', async () => {
        await openSubmenu();
        const search = document.querySelector<HTMLInputElement>('.theia-mobile-skills-attach-search')!;
        search.value = 'zzz';
        search.dispatchEvent(new window.Event('input'));
        expect(document.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-empty')?.textContent)
            .to.equal('No plugins match your search.');

        dismissMobileContextAttachMenu();
        listPlugins = async () => [];
        await openSubmenu();
        expect(document.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-empty')?.textContent)
            .to.equal('No plugins available.');
    });

    it('attaches a plugin to the message when its row is clicked', async () => {
        const { result } = await openSubmenu();
        Array.from(document.querySelectorAll<HTMLButtonElement>('.theia-mobile-skills-attach-scroll button'))[1].click();

        expect(await result).to.deep.equal([]);
        expect(calls).to.deep.equal([{ id: 'sentry@official', attached: true }]);
        expect(opened).to.deep.equal([]);
    });

    it('marks attached plugins and detaches them on click', async () => {
        attached = new Set(['figma@official']);
        const { result } = await openSubmenu();
        const first = document.querySelector<HTMLButtonElement>('.theia-mobile-skills-attach-scroll button')!;
        expect(first.getAttribute('aria-checked')).to.equal('true');
        expect(first.querySelector('.codicon-check')).to.not.equal(null);
        first.click();

        await result;
        expect(calls).to.deep.equal([{ id: 'figma@official', attached: false }]);
    });

    it('offers a disabled plugin for turning on and a not-installed one for install', async () => {
        await openSubmenu();
        expect(rows()[2].disabled).to.equal(false);
        expect(rows()[2].textContent).to.contain('Turn on');
    });

    it('opens the Plugins view from the manage row', async () => {
        const { result } = await openSubmenu();
        document.querySelector<HTMLButtonElement>('.theia-mobile-mcp-attach-settings')!.click();

        expect(await result).to.deep.equal([]);
        expect(opened).to.deep.equal(['browse']);
        expect(calls).to.deep.equal([]);
    });

    it('goes back to the main menu', async () => {
        await openSubmenu();
        document.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-attach-menu-back')!.click();

        expect(mainItem('Plugins')).to.not.equal(undefined);
    });

    it('reports a failed listing', async () => {
        listPlugins = () => Promise.reject(new Error('offline'));
        await openSubmenu();
        await flush();

        expect(document.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-empty')?.textContent)
            .to.equal('Could not load your plugins.');
    });

    function rows(): HTMLButtonElement[] {
        return Array.from(document.querySelectorAll<HTMLButtonElement>('.theia-mobile-skills-attach-scroll button'));
    }

    it('marks not-installed rows with an Install hint, installed ready rows with none', async () => {
        await openSubmenu();
        expect(rows()[3].textContent).to.contain('Install · Payments');
        expect(rows()[0].textContent).to.not.contain('Install');
    });

    it('searches the whole catalog, not-installed plugins included', async () => {
        await openSubmenu();
        const search = document.querySelector<HTMLInputElement>('.theia-mobile-skills-attach-search')!;
        search.value = 'payments';
        search.dispatchEvent(new window.Event('input'));
        expect(rowLabels()).to.deep.equal(['Stripe']);
    });

    it('tries a not-installed plugin, then attaches it', async () => {
        const { result } = await openSubmenu();
        rows()[3].click();

        expect(tried).to.deep.equal(['stripe@official']);
        expect(await result).to.deep.equal([]);
        expect(calls).to.deep.equal([{ id: 'stripe@official', attached: true }]);
    });

    it('tries a disabled plugin, then attaches it', async () => {
        const { result } = await openSubmenu();
        rows()[2].click();

        await result;
        expect(tried).to.deep.equal(['linear@official']);
        expect(calls).to.deep.equal([{ id: 'linear@official', attached: true }]);
    });

    it('shows a pending row while the plugin installs and ignores a second click', async () => {
        let finishTry: () => void = () => undefined;
        tryPlugin = id => new Promise<void>(resolve => { tried.push(id); finishTry = resolve; });
        const { result } = await openSubmenu();
        rows()[3].click();

        const pendingRow = rows()[3];
        expect(pendingRow.getAttribute('aria-busy')).to.equal('true');
        expect(pendingRow.querySelector('.codicon-loading')).to.not.equal(null);
        pendingRow.click();
        expect(tried).to.deep.equal(['stripe@official']);
        expect(calls).to.deep.equal([]);

        finishTry();
        await result;
        expect(calls).to.deep.equal([{ id: 'stripe@official', attached: true }]);
    });

    it('keeps the menu open and the plugin detached when the install fails', async () => {
        tryPlugin = () => Promise.reject(new Error('Install failed: quota'));
        await openSubmenu();
        rows()[3].click();
        await flush();

        expect(calls).to.deep.equal([]);
        expect(rows()[3].getAttribute('aria-busy')).to.equal(null);
        expect(document.querySelector('.theia-mobile-skills-attach-search')).to.not.equal(null);
        expect(document.body.textContent).to.contain('Install failed: quota');
    });

    it('renders the plugin icon, and the generic glyph when there is none', async () => {
        await openSubmenu();
        const first = rows()[0].querySelector('.theia-mobile-projects-sticky-composer-attach-menu-plugin-icon')!;
        expect(first.tagName).to.equal('IMG');
        expect(first.getAttribute('src')).to.equal('/qaap/api/plugins/icons/figma.png');
        const second = rows()[1].querySelector('.theia-mobile-projects-sticky-composer-attach-menu-plugin-icon')!;
        expect(second.classList.contains('codicon-extensions')).to.equal(true);
    });

    it('ignores an install that completes after its menu was dismissed and another opened', async () => {
        let finishTry: () => void = () => undefined;
        tryPlugin = id => new Promise<void>(resolve => { tried.push(id); finishTry = resolve; });
        const { result } = await openSubmenu();
        rows()[3].click();
        dismissMobileContextAttachMenu();
        expect(await result).to.deep.equal([]);

        const second = openMenu();
        expect(document.querySelectorAll('.theia-mobile-projects-sticky-composer-attach-menu')).to.have.length(1);
        finishTry();
        await flush();

        expect(document.querySelectorAll('.theia-mobile-projects-sticky-composer-attach-menu')).to.have.length(1);
        expect(mainItem('Plugins')).to.not.equal(undefined);
        expect(calls).to.deep.equal([]);
        dismissMobileContextAttachMenu();
        await second;
    });

    it('ignores an install failure after dismissal: the new menu shows no error, the global snackbar still reports it', async () => {
        let failTry: (error: Error) => void = () => undefined;
        tryPlugin = () => new Promise<void>((_resolve, reject) => { failTry = reject; });
        await openSubmenu();
        rows()[3].click();
        dismissMobileContextAttachMenu();

        void openMenu();
        failTry(new Error('Install failed: quota'));
        await flush();

        const menu = document.querySelector('.theia-mobile-projects-sticky-composer-attach-menu')!;
        expect(menu.textContent).to.not.contain('Install failed');
        expect(mainItem('Plugins')).to.not.equal(undefined);
        expect(calls).to.deep.equal([]);
    });

    it('lists an installed bundled plugin first and attaches it on click', async () => {
        listPlugins = async () => [
            { id: 'pdf@qaaq-office', name: 'Pdf', description: 'View PDFs', installed: true, enabled: true },
            ...PLUGINS,
        ];
        const { result } = await openSubmenu();
        expect(rowLabels()[0]).to.equal('Pdf');
        rows()[0].click();

        await result;
        expect(tried).to.deep.equal([]);
        expect(calls).to.deep.equal([{ id: 'pdf@qaaq-office', attached: true }]);
    });

    it('filterAttachMenuPlugins returns everything for a blank query', () => {
        expect(filterAttachMenuPlugins(PLUGINS, '  ')).to.have.length(4);
    });
});
