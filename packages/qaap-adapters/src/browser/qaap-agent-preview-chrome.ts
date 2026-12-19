// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_PREVIEW_PAINTED_MESSAGE } from '../common/qaap-preview-painted-message';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { addEventListener, codiconArray } from '@theia/core/lib/browser/widgets/widget';
import { createLucideArrowUpRightIcon } from './qaap-lucide-icons';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { MessageService } from '@theia/core/lib/common/message-service';
import { MiniBrowserProps } from '@theia/mini-browser/lib/browser/mini-browser-content';
import { normalizeMiniBrowserOpenUrl } from '@theia/mini-browser/lib/browser/mini-browser-url-utils';
import { QaapAgentPreviewChromeStyle as Style } from './qaap-agent-preview-chrome-style';
import { isQaapPreviewNavigableUrl, qaapPreviewWebSearchUrl, resolveQaapPreviewAddressInput } from './qaap-preview-address-input';
import { QaapPreviewBlockedFrameGuard } from './qaap-preview-blocked-frame-guard';
import { QaapPreviewVersionLabelSource, renderQaapPreviewVersionLabel } from './qaap-preview-version-label';
import {
    QAAP_DEV_PREVIEW_PATH_PREFIX,
    QAAP_IDENTITY_PREVIEW_PATH_PREFIX,
    normalizePreviewUrlForSameOrigin,
    resolveRememberedPreviewIdentityUrl,
    toPreviewUrlBarDisplayUrl,
} from './qaap-preview-url-utils';
import {
    QaapPreviewInlineInspector,
    type QaapPreviewInspectorDeps,
    wirePreviewInspectorResize,
} from './qaap-preview-inline-inspector';
import {
    QaapPreviewSurfaceHandle,
    QaapPreviewSurfaceRegistry,
} from './qaap-preview-surface-registry';
import {
    clearPreviewBrowsingHistory,
    faviconUrlForPreview,
    groupPreviewBrowsingHistory,
    previewHistoryEntryLabel,
    readPreviewBrowsingHistory,
    recordPreviewBrowsingVisit,
    removePreviewBrowsingHistoryEntry,
    type QaapPreviewHistoryEntry,
} from './qaap-preview-browsing-history';
import type {
    QaapAgentPreviewChromePage,
    QaapAgentPreviewChromePagesProvider,
} from './qaap-agent-preview-chrome-pages';
import { createPreviewEditButton } from './qaap-preview-edit-menu';
import { QaapPreviewMaximizeController } from './qaap-preview-maximize';
import { QaapPreviewFrameHistory } from './qaap-preview-frame-history';
import {
    getQaapNativeBrowserBridge,
    isPreviewElementVisible,
    isPreviewSlotOccludedByOverlay,
} from './qaap-native-browser-bridge';
import { QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX } from '../common/qaap-native-browser-protocol';
import { ELEMENT_PICKER_CANCEL_TYPE, ELEMENT_PICKER_MESSAGE_TYPE } from '@theia/qaap-element-inspector/lib/browser/element-inspector-types';
import {
    mountPreviewOverflowMenu,
    previewNotify,
    QaapPreviewOverflowMaximizeOption,
} from './qaap-preview-overflow-actions';

export interface QaapAgentPreviewChromeHost {
    getRoot(): HTMLElement;
    getFrame(): HTMLIFrameElement | undefined;
    getCurrentUrl(): string;
    getPageTitle(): string | undefined;
    navigate(url: string, options?: { hard?: boolean }): void | Promise<void>;
    reload(): void;
    hardReload(): void;
    openExternal(): void;
    copyCurrentUrl(): Promise<void>;
    takeScreenshot?(): void | Promise<void>;
    onPickElement?(): void;
    onToggleInspector?(): void;
}

export interface QaapAgentPreviewChromeOptions {
    readonly clipboard?: ClipboardService;
    readonly messageService?: MessageService;
    readonly embedded?: boolean;
    /** Optional project/workspace identifier for embedded, project-local browsing history. */
    readonly historyScope?: string;
    /** Extra toast feedback (e.g. mobile snackbar). */
    readonly notify?: (message: string, kind?: 'info' | 'warn') => void;
    /** Adds Maximize / Restore as the first overflow item when the host can maximize its preview. */
    readonly maximize?: QaapPreviewOverflowMaximizeOption;
}

let previewHistoryListId = 0;

/** Cursor-style preview chrome: address-bar history popover + overflow menu. */
export class QaapAgentPreviewChromeController implements Disposable {
    protected readonly toDispose = new DisposableCollection();
    protected historyOpen = false;
    protected historyPopoverAnchor: HTMLElement | undefined;
    protected historyPopoverQuery = '';
    /** Last rendered history rows; identical renders are skipped so the popover does not blink while typing. */
    protected historyRenderSignature: string | undefined;
    protected historyQueryTimer: number | undefined;
    protected historyComboboxInput: HTMLInputElement | undefined;
    protected historyRoot: HTMLElement | undefined;
    protected historyList: HTMLElement | undefined;
    protected overflowMenu: HTMLElement | undefined;
    protected overflowMenuDispose: (() => void) | undefined;
    protected historyPanel: HTMLElement | undefined;
    /** Open pages of the preview scope (browser tabs), listed above the history in the URL menu. */
    protected pagesProvider: QaapAgentPreviewChromePagesProvider | undefined;

    constructor(
        protected readonly host: QaapAgentPreviewChromeHost,
        protected readonly options: QaapAgentPreviewChromeOptions = {},
    ) {
        const root = host.getRoot();
        root.classList.add(Style.ROOT);
        if (options.embedded) {
            root.classList.add(Style.MOD_EMBEDDED);
        } else {
            root.classList.add(Style.MOD_MINI_BROWSER);
        }
        this.ensureHistoryPopover(root);
        const onResize = (): void => {
            if (this.historyOpen) {
                this.positionHistoryPopover();
            }
        };
        window.addEventListener('resize', onResize);
        this.toDispose.push(Disposable.create(() => window.removeEventListener('resize', onResize)));
        this.toDispose.push(Disposable.create(() => {
            root.classList.remove(
                Style.ROOT,
                Style.MOD_EMBEDDED,
                Style.MOD_MINI_BROWSER,
                Style.HISTORY_OPEN,
                Style.HISTORY_POPOVER,
            );
            this.historyRoot?.remove();
            this.overflowMenu?.remove();
        }));
    }

    setHistoryCombobox(input: HTMLInputElement): void {
        this.historyComboboxInput = input;
        const list = this.historyList;
        if (list && !list.id) {
            list.id = `qaap-preview-history-list-${++previewHistoryListId}`;
        }
        input.setAttribute('aria-haspopup', 'listbox');
        input.setAttribute('aria-expanded', String(this.historyOpen));
        if (list?.id) {
            input.setAttribute('aria-controls', list.id);
        }
    }

    /** Supplies the open pages listed in the URL menu; `undefined` hides the pages section and "New tab". */
    setPagesProvider(provider: QaapAgentPreviewChromePagesProvider | undefined): void {
        this.pagesProvider = provider;
        this.historyRenderSignature = undefined;
        if (this.historyOpen) {
            this.renderHistoryList();
        }
    }

    openHistoryPopover(anchor: HTMLElement): void {
        this.historyPopoverAnchor = anchor;
        this.historyPopoverQuery = '';
        this.toggleHistory(true);
    }

    updateHistoryPopoverQuery(query: string): void {
        this.historyPopoverQuery = query;
        if (!this.historyOpen || this.historyQueryTimer !== undefined) {
            return;
        }
        // Coalesce keystrokes: rebuilding the list on every key made the popover (and favicons) flicker.
        this.historyQueryTimer = window.setTimeout(() => {
            this.historyQueryTimer = undefined;
            if (this.historyOpen) {
                this.renderHistoryList();
            }
        }, 120);
    }

    dispose(): void {
        window.clearTimeout(this.historyQueryTimer);
        this.historyQueryTimer = undefined;
        this.toDispose.dispose();
    }

    /** Toolbar buttons for mini-browser (reload + overflow). */
    attachToolbarControls(
        toolbar: HTMLElement,
        beforeFirst?: HTMLElement,
        reloadButton?: HTMLButtonElement,
    ): void {
        const overflowBtn = this.createToolbarIconButton(
            nls.localize('qaap/preview/moreActions', 'More preview actions'),
            'kebab-vertical',
            Style.TOOLBAR_OVERFLOW,
        );
        this.toDispose.push(addEventListener(overflowBtn, 'click', (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            this.toggleOverflowMenu(overflowBtn);
        }));

        if (reloadButton) {
            if (beforeFirst) {
                toolbar.insertBefore(reloadButton, beforeFirst);
            } else {
                toolbar.insertBefore(reloadButton, toolbar.firstChild);
            }
        }
        if (beforeFirst) {
            toolbar.appendChild(overflowBtn);
        } else {
            toolbar.appendChild(overflowBtn);
        }
    }

    recordNavigationIntent(url: string): void {
        const trimmed = url.trim();
        if (!trimmed || trimmed === 'about:blank') {
            return;
        }
        recordPreviewBrowsingVisit(trimmed, this.host.getPageTitle(), this.options.historyScope);
        // Frame loads (dev-server holding page, HMR reloads) must not reshuffle the list under the user's typing.
        if (this.historyOpen && document.activeElement !== this.historyComboboxInput) {
            this.renderHistoryList();
        }
    }

    recordVisit(): void {
        const url = this.host.getCurrentUrl();
        if (!url) {
            return;
        }
        this.recordNavigationIntent(url);
    }

    toggleHistory(open?: boolean): void {
        this.historyOpen = open ?? !this.historyOpen;
        const root = this.host.getRoot();
        root.classList.toggle(Style.HISTORY_OPEN, this.historyOpen);
        root.classList.toggle(Style.HISTORY_POPOVER, this.historyOpen);
        this.historyComboboxInput?.setAttribute(
            'aria-expanded',
            String(this.historyOpen),
        );
        if (this.historyRoot) {
            this.historyRoot.hidden = !this.historyOpen;
            this.historyRoot.classList.toggle(Style.HISTORY_POPOVER, this.historyOpen);
        }
        if (this.historyPanel) {
            if (this.historyOpen) {
                this.positionHistoryPopover();
            } else {
                this.resetHistoryPopoverPosition();
            }
        }
        if (this.historyOpen) {
            this.renderHistoryList();
        }
    }

    protected ensureHistoryPopover(root: HTMLElement): void {
        const historyRoot = document.createElement('div');
        historyRoot.className = Style.HISTORY;
        historyRoot.hidden = true;

        const backdrop = document.createElement('button');
        backdrop.type = 'button';
        backdrop.className = Style.HISTORY_BACKDROP;
        backdrop.setAttribute('aria-label', nls.localize('qaap/preview/closeHistory', 'Close history'));
        this.toDispose.push(addEventListener(backdrop, 'click', () => this.toggleHistory(false)));

        const panel = document.createElement('aside');
        panel.className = Style.HISTORY_PANEL;
        panel.setAttribute('role', 'navigation');
        panel.setAttribute('aria-label', nls.localize('qaap/preview/historyTitle', 'Browsing history'));

        const panelBody = document.createElement('div');
        panelBody.className = Style.HISTORY_PANEL_BODY;

        const list = document.createElement('div');
        list.className = 'qaap-agent-preview-history-list';
        list.setAttribute('role', 'listbox');
        this.historyList = list;

        panelBody.append(list);
        panel.append(panelBody);
        this.toDispose.push(addEventListener(panel, 'pointerdown', (e: PointerEvent) => e.stopPropagation()));
        historyRoot.append(backdrop, panel);
        this.historyPanel = panel;
        const contentAnchor = root.querySelector(
            '.theia-mini-browser-content-area, .qaap-agent-preview-embedded-body',
        );
        if (contentAnchor instanceof HTMLElement) {
            contentAnchor.appendChild(historyRoot);
        } else {
            root.appendChild(historyRoot);
        }
        this.historyRoot = historyRoot;

        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape' && this.historyOpen) {
                this.toggleHistory(false);
            }
        };
        window.addEventListener('keydown', onKey);
        this.toDispose.push(Disposable.create(() => window.removeEventListener('keydown', onKey)));
    }

    protected positionHistoryPopover(): void {
        const anchor = this.historyPopoverAnchor;
        const panel = this.historyPanel;
        const container = this.historyRoot?.parentElement;
        if (!anchor || !panel || !container) {
            return;
        }
        const anchorRect = anchor.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        const maxWidth = Math.max(0, containerRect.width - 16);
        // Roomy menu: at least 320px and up to 480px, never wider than the container allows.
        const width = Math.min(maxWidth, Math.max(anchorRect.width, 320, Math.min(480, maxWidth)));
        const left = Math.max(8, Math.min(
            anchorRect.left - containerRect.left,
            containerRect.width - width - 8,
        ));
        const top = anchorRect.bottom - containerRect.top;
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
        panel.style.width = `${width}px`;
        panel.style.maxWidth = `${maxWidth}px`;
    }

    protected resetHistoryPopoverPosition(): void {
        if (!this.historyPanel) {
            return;
        }
        this.historyPanel.style.removeProperty('top');
        this.historyPanel.style.removeProperty('right');
        this.historyPanel.style.removeProperty('bottom');
        this.historyPanel.style.removeProperty('left');
        this.historyPanel.style.removeProperty('width');
        this.historyPanel.style.removeProperty('max-width');
    }

    protected renderHistoryList(): void {
        if (!this.historyList || !this.historyRoot) {
            return;
        }
        this.historyRoot.hidden = !this.historyOpen;
        const query = this.historyPopoverQuery.trim().toLowerCase();
        const provider = this.pagesProvider;
        const pages = (provider?.listPages() ?? []).filter(page => !query
            || page.label.toLowerCase().includes(query)
            || (page.url ?? '').toLowerCase().includes(query));
        const canAddPage = provider?.canAddPage() ?? false;
        const entries = readPreviewBrowsingHistory(this.options.historyScope).filter(entry => {
            if (!query) {
                return true;
            }
            const label = previewHistoryEntryLabel(entry).toLowerCase();
            return label.includes(query) || entry.url.toLowerCase().includes(query);
        });
        const sections = groupPreviewBrowsingHistory(entries);
        // Pages carry live titles and URLs, so they belong in the signature or an update would be skipped.
        const pagesSignature = provider ? JSON.stringify([pages, canAddPage]) : '';
        const signature = `${query}\n${pagesSignature}\n${sections.map(section => `${section.labelKey}:${section.entries.map(entry => `${entry.url}|${entry.title}`).join(',')}`).join('\n')}`;
        if (signature === this.historyRenderSignature && this.historyList.firstChild) {
            return;
        }
        this.historyRenderSignature = signature;
        const rows = document.createDocumentFragment();
        if (provider && !query) {
            rows.append(this.createNewPageItem(canAddPage));
        }
        if (provider && pages.length) {
            rows.append(this.createOpenPagesSection(pages));
        }
        if (!sections.length && !pages.length) {
            const empty = document.createElement('div');
            empty.className = Style.HISTORY_EMPTY;
            empty.textContent = nls.localize('qaap/preview/historyEmpty', 'No pages visited yet.');
            rows.append(empty);
            if (query) {
                rows.append(this.createWebSearchItem(query));
            }
            this.historyList.replaceChildren(rows);
            return;
        }
        for (const section of sections) {
            const sectionEl = document.createElement('section');
            sectionEl.className = Style.HISTORY_SECTION;
            const title = document.createElement('div');
            title.className = Style.HISTORY_SECTION_TITLE;
            title.textContent = nls.localize(section.labelKey, section.defaultLabel);
            sectionEl.append(title);
            for (const entry of section.entries) {
                sectionEl.append(this.createHistoryItem(entry));
            }
            rows.append(sectionEl);
        }
        if (query) {
            rows.append(this.createWebSearchItem(query));
        }
        // Single swap: the list is never observed empty between renders.
        this.historyList.replaceChildren(rows);
    }

    protected createNewPageItem(canAddPage: boolean): HTMLElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${Style.HISTORY_ITEM} ${Style.HISTORY_NEW_PAGE}`;
        btn.setAttribute('role', 'option');
        btn.disabled = !canAddPage;
        const label = nls.localize('qaap/preview/newTab', 'New tab');
        btn.setAttribute('aria-label', label);
        const icon = document.createElement('span');
        icon.className = `${Style.HISTORY_PAGE_ICON} codicon codicon-add`;
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = Style.HISTORY_ITEM_LABEL;
        text.textContent = label;
        btn.append(icon, text);
        btn.addEventListener('click', () => {
            this.pagesProvider?.addPage();
            this.toggleHistory(false);
        });
        return btn;
    }

    protected createOpenPagesSection(pages: readonly QaapAgentPreviewChromePage[]): HTMLElement {
        const sectionEl = document.createElement('section');
        sectionEl.className = Style.HISTORY_SECTION;
        const title = document.createElement('div');
        title.className = Style.HISTORY_SECTION_TITLE;
        title.textContent = nls.localize('qaap/preview/openTabs', 'Open tabs');
        sectionEl.append(title);
        for (const page of pages) {
            sectionEl.append(this.createPageItem(page));
        }
        return sectionEl;
    }

    protected createPageItem(page: QaapAgentPreviewChromePage): HTMLElement {
        const row = document.createElement('div');
        row.className = Style.HISTORY_ROW;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${Style.HISTORY_ITEM} ${Style.HISTORY_ROW_MAIN}`;
        btn.classList.toggle('theia-mod-active', page.active);
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', String(page.active));
        btn.setAttribute('aria-label', page.label);
        const favicon = page.primary ? undefined : faviconUrlForPreview(page.url ?? '');
        if (page.primary) {
            const icon = document.createElement('span');
            icon.className = `${Style.HISTORY_PAGE_ICON} codicon codicon-play-circle`;
            icon.setAttribute('aria-hidden', 'true');
            btn.append(icon);
        } else if (favicon) {
            const icon = document.createElement('img');
            icon.className = Style.HISTORY_ITEM_ICON;
            icon.alt = '';
            icon.loading = 'lazy';
            icon.src = favicon;
            btn.append(icon);
        } else {
            const icon = document.createElement('span');
            icon.className = `${Style.HISTORY_PAGE_ICON} codicon codicon-globe`;
            icon.setAttribute('aria-hidden', 'true');
            btn.append(icon);
        }
        const label = document.createElement('span');
        label.className = Style.HISTORY_ITEM_LABEL;
        label.textContent = page.label;
        btn.append(label);
        btn.addEventListener('click', () => {
            this.pagesProvider?.activatePage(page.id);
            this.toggleHistory(false);
        });
        row.append(btn);
        if (!page.primary) {
            row.append(this.createRowRemoveButton(
                nls.localize('qaap/preview/closeTab', 'Close tab: {0}', page.label),
                () => {
                    this.pagesProvider?.closePage(page.id);
                    this.refreshHistoryAfterRemove();
                },
            ));
        }
        return row;
    }

    protected createHistoryItem(entry: QaapPreviewHistoryEntry): HTMLElement {
        const row = document.createElement('div');
        row.className = Style.HISTORY_ROW;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${Style.HISTORY_ITEM} ${Style.HISTORY_ROW_MAIN}`;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-label', previewHistoryEntryLabel(entry));
        const icon = document.createElement('img');
        icon.className = Style.HISTORY_ITEM_ICON;
        icon.alt = '';
        icon.loading = 'lazy';
        const favicon = faviconUrlForPreview(entry.url);
        if (favicon) {
            icon.src = favicon;
        } else {
            icon.hidden = true;
        }
        const label = document.createElement('span');
        label.className = Style.HISTORY_ITEM_LABEL;
        label.textContent = previewHistoryEntryLabel(entry);
        btn.append(icon, label);
        btn.addEventListener('click', () => {
            void this.host.navigate(entry.url);
            this.toggleHistory(false);
        });
        row.append(btn, this.createRowRemoveButton(
            nls.localize('qaap/preview/removeFromHistory', 'Remove from history: {0}', previewHistoryEntryLabel(entry)),
            () => {
                // Remove by the entry's own scope: the list shows the entry under that scope.
                removePreviewBrowsingHistoryEntry(entry.url, entry.scope);
                this.refreshHistoryAfterRemove();
            },
        ));
        return row;
    }

    /**
     * Small x beside a menu row. It is a sibling of the row button (no nested buttons), keeps the
     * press from moving focus, and re-renders the list in place so the menu stays open.
     */
    protected createRowRemoveButton(label: string, onRemove: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `${Style.HISTORY_ROW_REMOVE} codicon codicon-close`;
        button.title = label;
        button.setAttribute('aria-label', label);
        const keepFocus = (event: Event): void => event.preventDefault();
        button.addEventListener('pointerdown', keepFocus);
        button.addEventListener('mousedown', keepFocus);
        button.addEventListener('click', (event: MouseEvent) => {
            event.preventDefault();
            event.stopPropagation();
            onRemove();
        });
        return button;
    }

    protected refreshHistoryAfterRemove(): void {
        this.historyRenderSignature = undefined;
        this.renderHistoryList();
    }

    protected createWebSearchItem(query: string): HTMLElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${Style.HISTORY_ITEM} ${Style.HISTORY_WEB_SEARCH}`;
        btn.setAttribute('role', 'option');
        const label = nls.localize('qaap/preview/searchWeb', 'Search the web');
        btn.setAttribute('aria-label', `${label}: ${query}`);

        const icon = document.createElement('span');
        icon.className = `${Style.HISTORY_WEB_SEARCH_ICON} codicon codicon-search`;
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = Style.HISTORY_ITEM_LABEL;
        text.textContent = label;
        btn.append(icon, text);
        btn.addEventListener('click', () => {
            // Search engines never allow framing: open the results in a real tab right away.
            window.open(qaapPreviewWebSearchUrl(query), '_blank', 'noopener,noreferrer');
            this.toggleHistory(false);
        });
        return btn;
    }

    protected toggleOverflowMenu(anchor: HTMLElement): void {
        if (this.overflowMenu) {
            this.closeOverflowMenu();
            return;
        }
        const mounted = mountPreviewOverflowMenu({
            anchor,
            getContext: () => this.createOverflowActionContext(),
            onClose: () => this.closeOverflowMenu(),
            maximize: this.options.maximize,
        });
        this.overflowMenu = mounted.menu;
        this.overflowMenuDispose = mounted.dispose;
    }

    protected createOverflowActionContext() {
        return {
            getFrame: () => this.host.getFrame(),
            getCurrentUrl: () => this.host.getCurrentUrl(),
            reload: () => this.host.reload(),
            hardReload: () => this.host.hardReload(),
            openExternal: () => this.host.openExternal(),
            copyCurrentUrl: () => this.host.copyCurrentUrl(),
            clipboard: this.options.clipboard,
            messageService: this.options.messageService,
            notify: this.options.notify,
            clearHistory: () => this.clearHistory(),
        };
    }

    protected closeOverflowMenu(): void {
        this.overflowMenuDispose?.();
        this.overflowMenuDispose = undefined;
        this.overflowMenu = undefined;
    }

    protected clearHistory(): void {
        clearPreviewBrowsingHistory(this.options.historyScope);
        this.renderHistoryList();
        previewNotify(
            { messageService: this.options.messageService, notify: this.options.notify },
            nls.localize('qaap/preview/historyCleared', 'Browsing history cleared'),
        );
    }

    protected createToolbarIconButton(title: string, icon: string, className: string): HTMLButtonElement {
        return createQaapPreviewToolbarIconButton(title, icon, className);
    }
}

/** Icon toolbar control matching Qaap preview chrome (codicon, hover pill). */
export function createQaapPreviewToolbarIconButton(title: string, icon: string, className: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = title;
    button.classList.add(className, ...codiconArray(icon));
    return button;
}

/** Open-in-browser control at the URL field end (lucide arrow, revealed on URL-field hover). */
export function createQaapPreviewOpenExternalButton(label: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.classList.add(
        'theia-mini-browser-url-field-go',
        'theia-mini-browser-workbench-button',
        'theia-mini-browser-open',
    );
    button.append(createLucideArrowUpRightIcon());
    return button;
}

export type { QaapPreviewInspectorDeps } from './qaap-preview-inline-inspector';

export interface EmbeddedAgentPreviewChromeOptions extends QaapAgentPreviewChromeOptions {
    readonly url: string;
    readonly readOnlyUrl?: boolean;
    readonly onNavigate?: (url: string, meta?: { readonly source: 'user' | 'programmatic' }) => void;
    /**
     * Called after the shown page changed on its own (frame load, in-page navigation, native view
     * state update), so hosts can refresh labels derived from {@link EmbeddedAgentPreviewChrome.getPageTitle}.
     */
    readonly onPageChange?: () => void;
    /**
     * Resolves a URL the user typed before navigating (e.g. claims a `/qaap-dev/:port` target for
     * this workspace and returns its identity URL). Without it an unclaimed port answered 403.
     */
    readonly resolveTypedUrl?: (url: string) => Promise<string | undefined>;
    readonly openExternal?: (url: string) => void;
    readonly previewSurfaces?: QaapPreviewSurfaceRegistry;
    readonly inspectorDeps?: QaapPreviewInspectorDeps;
    readonly onPickElement?: () => void;
    readonly onToggleInspector?: () => void;
    readonly onAnnotate?: () => void;
    readonly getAnnotationScope?: () => import('./qaap-preview-annotation-types').PreviewAnnotationScope | undefined;
    /**
     * When provided (Work Hub), annotation popover footer gets sticky-composer
     * agent/model controls that share session preference with the transcript composer.
     */
    readonly composerSession?: import('./qaap-preview-annotation-popover').AnnotationComposerSessionControls;
}

export interface EmbeddedAgentPreviewChrome extends Disposable {
    readonly root: HTMLElement;
    readonly frame: HTMLIFrameElement;
    readonly controller: QaapAgentPreviewChromeController;
    setUrl(url: string): void;
    /** Shows the revision the preview runs in the toolbar; `undefined` hides the label. */
    setVersion(version: QaapPreviewVersionLabelSource | undefined): void;
    /** URL actually loaded in the frame — never the (possibly half-typed) URL field value. */
    getCurrentUrl(): string;
    /** Title of the shown page when readable (same-origin frame or native view); `undefined` otherwise. */
    getPageTitle?(): string | undefined;
    /** True while the URL field is focused or holds an uncommitted user edit (survives transient blur). */
    hasUnsavedUrlDraft(): boolean;
    /** True while the user is focused/typing inside the previewed page (iframe or Electron WebContentsView). */
    isFrameFocused(): boolean;
    navigate(url: string): void | Promise<void>;
    reload(): void;
    hardReload?(): void;
    /** Returns the native Electron WebContentsView id when backed by the desktop bridge. */
    getNativeViewId?(): string | undefined;
    /** Ensures the native Electron WebContentsView is mounted & synced, returning its viewId. */
    ensureNativeViewReady?(url?: string): Promise<string | undefined>;
    /** Shows or clears a compact live agent-control indicator pill in the preview toolbar. */
    setAgentActivity?(label: string | undefined): void;
    /** Lists the host's open pages in the URL field menu; `undefined` removes them. */
    setPagesProvider?(provider: QaapAgentPreviewChromePagesProvider | undefined): void;
}

let nativeBrowserViewCounter = 0;

/** Full preview chrome for embedded hosts (e.g. mobile transcript Preview tab). */
export function mountEmbeddedAgentPreviewChrome(
    host: HTMLElement,
    options: EmbeddedAgentPreviewChromeOptions,
): EmbeddedAgentPreviewChrome {
    const disposables = new DisposableCollection();
    const root = document.createElement('div');
    root.className = 'qaap-agent-preview-embedded';
    host.replaceChildren(root);

    const toolbar = document.createElement('div');
    toolbar.className = 'qaap-agent-preview-embedded-toolbar theia-mini-browser-toolbar';

    const backLabel = nls.localize('qaap/preview/showPreviousPage', 'Show the previous page');
    const forwardLabel = nls.localize('qaap/preview/showNextPage', 'Show the next page');
    const backBtn = createQaapPreviewToolbarIconButton(backLabel, 'arrow-left', Style.TOOLBAR_BACK);
    backBtn.setAttribute('aria-label', backLabel);
    backBtn.disabled = true;
    const forwardBtn = createQaapPreviewToolbarIconButton(forwardLabel, 'arrow-right', Style.TOOLBAR_FORWARD);
    forwardBtn.setAttribute('aria-label', forwardLabel);
    forwardBtn.disabled = true;

    const urlField = document.createElement('div');
    urlField.className = 'theia-mini-browser-url-field';

    const versionLabel = document.createElement('span');
    versionLabel.className = 'qaap-preview-version-label';
    renderQaapPreviewVersionLabel(versionLabel, undefined);

    const agentActivityBadge = document.createElement('span');
    agentActivityBadge.className = 'qaap-preview-agent-activity';
    agentActivityBadge.setAttribute('role', 'status');
    agentActivityBadge.setAttribute('aria-live', 'polite');
    agentActivityBadge.hidden = true;
    const agentActivityDot = document.createElement('span');
    agentActivityDot.className = 'qaap-preview-agent-activity-dot';
    agentActivityDot.setAttribute('aria-hidden', 'true');
    const agentActivityText = document.createElement('span');
    agentActivityText.className = 'qaap-preview-agent-activity-text';
    agentActivityBadge.append(agentActivityDot, agentActivityText);

    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.className = 'theia-input';
    urlInput.spellcheck = false;
    urlInput.readOnly = !!options.readOnlyUrl;
    urlField.append(urlInput);

    const openExternalLabel = nls.localize('theia/mini-browser/openInNewBrowserTab', 'Open in New Browser Tab');
    const openBtn = createQaapPreviewOpenExternalButton(openExternalLabel);
    urlField.append(openBtn);

    const body = document.createElement('div');
    body.className = 'theia-mini-browser-content-area qaap-agent-preview-embedded-body qaap-preview-content-area';

    const split = document.createElement('div');
    split.className = 'qaap-preview-split';

    const frameSlot = document.createElement('div');
    frameSlot.className = 'qaap-preview-frame-slot';

    const inspectorSlot = document.createElement('aside');
    inspectorSlot.className = 'qaap-preview-inspector-slot';

    const frame = document.createElement('iframe');
    const sandbox = (MiniBrowserProps.SandboxOptions.DEFAULT).map(name => MiniBrowserProps.SandboxOptions[name]);
    frame.sandbox.add(...sandbox);
    frameSlot.append(frame);
    split.append(frameSlot, inspectorSlot);
    body.append(split);
    wirePreviewInspectorResize(split, inspectorSlot, disposables);

    let surfaceHandle: QaapPreviewSurfaceHandle | undefined;
    if (options.previewSurfaces) {
        surfaceHandle = options.previewSurfaces.registerEmbedded(frame, disposables, root);
    }

    const workbench = document.createElement('div');
    workbench.className = 'theia-mini-browser-workbench-controls';

    /**
     * Desktop: Annotate and Select run on the in-page bridge of the `<iframe>`, which the native
     * WebContentsView does not have. Set once the native view exists (below); it swaps to the frame
     * for the session and back afterwards. Web builds run `start` directly.
     */
    let runInPreviewFrame: ((start: () => void, kind: 'select' | 'annotate' | 'inspector') => void) | undefined;
    const pickHandler = (): void => {
        const start = (): void => {
            if (surfaceHandle) {
                surfaceHandle.picker.startElementPicker();
                return;
            }
            options.onPickElement?.();
        };
        if (runInPreviewFrame) {
            runInPreviewFrame(start, 'select');
        } else {
            start();
        }
    };
    const inspectorHandler = (): void => {
        const start = (): void => {
            if (surfaceHandle) {
                void surfaceHandle.picker.openElementInspector();
                return;
            }
            options.onToggleInspector?.();
        };
        if (runInPreviewFrame) {
            runInPreviewFrame(start, 'inspector');
        } else {
            start();
        }
    };

    let inlineInspector: QaapPreviewInlineInspector | undefined;
    if (options.inspectorDeps) {
        inlineInspector = new QaapPreviewInlineInspector(inspectorSlot, {
            service: options.inspectorDeps.service,
            commands: options.inspectorDeps.commands,
            messageService: options.messageService,
            toDispose: disposables,
        });
        surfaceHandle?.picker.connectInlineInspector(inlineInspector);
    }

    const annotateHandler = (): void => {
        const start = (): void => {
            if (surfaceHandle) {
                surfaceHandle.picker.startAnnotateMode();
                return;
            }
            options.onAnnotate?.();
        };
        if (runInPreviewFrame) {
            runInPreviewFrame(start, 'annotate');
        } else {
            start();
        }
    };
    const editBtn = createPreviewEditButton({
        onSelectSelection: pickHandler,
        onSelectAnnotate: annotateHandler,
        toDispose: disposables,
    });
    // Maximize lives in the overflow menu (first item) to save toolbar width; the controller keeps
    // the scope classes and is handed to the overflow menu below.
    const maximizeController = new QaapPreviewMaximizeController(() => root);
    disposables.push(maximizeController);
    workbench.append(editBtn);

    // Parent workbench under chrome before mounting annotate toolbar — otherwise
    // ensureAnnotateToolbar cannot resolve `.qaap-agent-preview-embedded-toolbar`.
    // Order: Back, Forward, URL field, version label, Edit, Overflow.
    // The live agent activity badge is attached lazily only while an agent controls the browser
    // so the idle toolbar DOM stays 1:1 with the toolbar skeleton.
    toolbar.append(backBtn, forwardBtn, urlField, versionLabel, workbench);
    root.append(toolbar, body);

    if (surfaceHandle) {
        surfaceHandle.picker.setNotify(options.notify);
        if (options.composerSession) {
            surfaceHandle.picker.setComposerSession(options.composerSession);
        }
        surfaceHandle.picker.ensureAnnotationController(frameSlot, workbench);
        if (options.getAnnotationScope) {
            surfaceHandle.picker.setAnnotationScopeProvider(options.getAnnotationScope);
        }
    }

    let currentUrl = normalizePreviewNavigateUrl(options.url);
    let previewController: QaapAgentPreviewChromeController | undefined;
    const frameHistory = new QaapPreviewFrameHistory();
    const openExternalUrl = (target: string): void => {
        if (options.openExternal) {
            options.openExternal(target);
        } else {
            window.open(target, '_blank', 'noopener,noreferrer');
        }
    };
    const blockedFrameGuard = new QaapPreviewBlockedFrameGuard({
        frame,
        getCardHost: () => frameSlot,
        openExternal: openExternalUrl,
    });
    disposables.push(blockedFrameGuard);

    // Separate committed frame URL from the user's in-progress URL draft (dirty latch):
    // background polls, iframe reloads, or transient blurs (e.g. clicking the history popover
    // or switching windows) must never overwrite text the user is typing in the address bar.
    // Only an explicit user commit (Enter, history/back/forward navigation) or Escape clears it.
    let urlDraftDirty = false;
    const formatUrlForInput = (value: string): string => {
        const sanitized = sanitizePreviewDisplayUrl(value);
        return sanitized === 'about:blank' ? '' : sanitized;
    };
    const syncUrlInput = (value: string, force = false): void => {
        if (!force && (document.activeElement === urlInput || urlDraftDirty)) {
            return;
        }
        // The bar shows the readable `localhost:<port>` form of an isolated identity preview.
        urlInput.value = toPreviewUrlBarDisplayUrl(value);
    };

    const nativeBridge = getQaapNativeBrowserBridge();
    const nativeViewId = nativeBridge ? `qaap-nb-${++nativeBrowserViewCounter}` : undefined;
    let nativeViewEnsured = false;
    let nativeEnsurePromise: Promise<unknown> | undefined;
    let nativeTitle: string | undefined;
    let nativeFocused = false;
    let nativeCanGoBack = false;
    let nativeCanGoForward = false;
    let nativeBoundsRaf: number | undefined;
    let lastNativeBoundsSig = '';
    /** Annotate / Select session running in the `<iframe>` instead of the native view. */
    let interactionFrameActive = false;
    let nativePlaceholder: HTMLImageElement | undefined;
    const removeNativePlaceholder = (): void => {
        nativePlaceholder?.remove();
        nativePlaceholder = undefined;
    };
    if (nativeBridge) {
        // Native WebContentsView paints over frameSlot; keep the fallback iframe hidden to avoid double loads.
        frame.style.display = 'none';
        root.classList.add('qaap-mod-native-browser');
    }

    const syncHistoryButtons = (): void => {
        if (nativeBridge) {
            backBtn.disabled = !nativeCanGoBack;
            forwardBtn.disabled = !nativeCanGoForward;
            return;
        }
        backBtn.disabled = !frameHistory.canGoBack();
        forwardBtn.disabled = !frameHistory.canGoForward();
    };

    // While the frame navigates, the toolbar draws the same sliding progress bar as the sessions
    // list on its bottom edge; the next `load` clears it (fired for cross-origin documents too).
    const setFrameLoading = (loading: boolean): void => {
        toolbar.classList.toggle('qaap-mod-frame-loading', loading);
    };

    const hasLocalSlotOverlay = (): boolean => Boolean(
        frameSlot.querySelector('.theia-mobile-transcript-preview-launch-overlay, .theia-mobile-transcript-preview-empty-overlay, .qaap-preview-annotation-canvas, .qaap-preview-picker-overlay')
    );

    const syncNativeBoundsNow = (): void => {
        nativeBoundsRaf = undefined;
        if (!nativeBridge || !nativeViewId || !nativeViewEnsured) {
            return;
        }
        const isRealUrl = !!currentUrl && currentUrl !== 'about:blank' && !root.classList.contains('theia-mod-empty-preview');
        const rect = frameSlot.getBoundingClientRect();
        const slotShown = isRealUrl
            && !interactionFrameActive
            && isPreviewElementVisible(frameSlot)
            && rect.width >= QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX
            && rect.height >= QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX
            && !hasLocalSlotOverlay();
        const occluded = slotShown && isPreviewSlotOccludedByOverlay(rect, document, root);
        const visible = slotShown && !occluded;
        const bounds = {
            x: Math.max(0, Math.round(rect.left)),
            y: Math.max(0, Math.round(rect.top)),
            width: Math.max(0, Math.round(rect.width)),
            height: Math.max(0, Math.round(rect.height)),
        };
        const sig = visible
            ? `1:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
            : '0';
        if (sig === lastNativeBoundsSig) {
            return;
        }
        const wasShown = lastNativeBoundsSig.startsWith('1:');
        lastNativeBoundsSig = sig;
        if (visible) {
            removeNativePlaceholder();
            void nativeBridge.setBounds(nativeViewId, bounds, true);
            return;
        }
        if (!occluded || !wasShown || !nativeBridge.capturePlaceholder) {
            removeNativePlaceholder();
            void nativeBridge.setBounds(nativeViewId, bounds, false);
            return;
        }
        // A menu or popover opens over the page: the native view paints above every DOM element,
        // so it has to hide. Paint a still of the page in its place instead of an empty slot.
        const viewId = nativeViewId;
        void nativeBridge.capturePlaceholder(viewId)
            .catch(() => undefined)
            .then(dataUrl => {
                if (lastNativeBoundsSig !== '0') {
                    return;
                }
                if (dataUrl && !interactionFrameActive) {
                    const image = nativePlaceholder ?? document.createElement('img');
                    image.className = 'qaap-native-browser-placeholder';
                    image.alt = '';
                    image.src = dataUrl;
                    if (!image.isConnected) {
                        frameSlot.append(image);
                    }
                    nativePlaceholder = image;
                }
                void nativeBridge.setBounds(viewId, bounds, false);
            });
    };

    const scheduleNativeBoundsSync = (): void => {
        if (!nativeBridge || !nativeViewId || !nativeViewEnsured || nativeBoundsRaf !== undefined) {
            return;
        }
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            nativeBoundsRaf = window.requestAnimationFrame(syncNativeBoundsNow);
        } else {
            syncNativeBoundsNow();
        }
    };

    if (nativeBridge && nativeViewId) {
        let watchTimer: number | undefined;
        let urlAtStart = '';
        /** Select started and the user has neither picked an element nor cancelled yet. */
        let selectPending = false;
        const onPickerMessage = (event: MessageEvent): void => {
            if (!interactionFrameActive || event.source !== frame.contentWindow) {
                return;
            }
            const type = (event.data as { type?: unknown } | undefined)?.type;
            if (type === ELEMENT_PICKER_MESSAGE_TYPE || type === ELEMENT_PICKER_CANCEL_TYPE) {
                selectPending = false;
            }
        };
        window.addEventListener('message', onPickerMessage);
        const inspectorOpen = (): boolean => inlineInspector?.isOpen() ?? false;
        const leaveInteractionFrame = (): void => {
            if (!interactionFrameActive) {
                return;
            }
            if (watchTimer !== undefined) {
                window.clearInterval(watchTimer);
                watchTimer = undefined;
            }
            interactionFrameActive = false;
            selectPending = false;
            root.classList.remove('qaap-mod-native-interaction');
            frame.style.display = 'none';
            // The user may have navigated inside the frame; the native view follows.
            const reached = currentUrl;
            frame.src = 'about:blank';
            if (reached && reached !== urlAtStart && reached !== 'about:blank') {
                void nativeBridge.navigate(nativeViewId, reached);
            }
            lastNativeBoundsSig = '';
            scheduleNativeBoundsSync();
        };
        runInPreviewFrame = (start, kind) => {
            if (interactionFrameActive) {
                selectPending = selectPending || kind === 'select';
                start();
                return;
            }
            const target = currentUrl;
            if (!target || target === 'about:blank') {
                start();
                return;
            }
            interactionFrameActive = true;
            selectPending = kind === 'select';
            urlAtStart = target;
            removeNativePlaceholder();
            root.classList.add('qaap-mod-native-interaction');
            frame.style.display = '';
            lastNativeBoundsSig = '';
            syncNativeBoundsNow();
            const onLoad = (): void => {
                frame.removeEventListener('load', onLoad);
                if (!interactionFrameActive) {
                    return;
                }
                start();
                // The session ends once nothing uses the frame any more: no pick pending, back to
                // browse mode (annotations sent or the toolbar closed) and the inspector closed.
                watchTimer = window.setInterval(() => {
                    if (!selectPending && (surfaceHandle?.picker.getInteractionMode() ?? 'browse') === 'browse' && !inspectorOpen()) {
                        leaveInteractionFrame();
                    }
                }, 600);
            };
            frame.addEventListener('load', onLoad);
            blockedFrameGuard.arm(target);
            frame.src = target;
        };
        disposables.push({
            dispose: () => {
                if (watchTimer !== undefined) {
                    window.clearInterval(watchTimer);
                }
                window.removeEventListener('message', onPickerMessage);
                runInPreviewFrame = undefined;
            },
        });
    }

    if (nativeBridge && nativeViewId) {
        disposables.push(nativeBridge.subscribe(nativeViewId, event => {
            if (event.url && event.url !== 'about:blank') {
                currentUrl = event.url;
                syncUrlInput(sanitizePreviewDisplayUrl(event.url));
            }
            if (event.title !== undefined) {
                nativeTitle = event.title;
            }
            nativeCanGoBack = event.canGoBack;
            nativeCanGoForward = event.canGoForward;
            nativeFocused = Boolean(event.focused);
            syncHistoryButtons();
            setFrameLoading(event.loading);
            if (!event.loading && currentUrl && currentUrl !== 'about:blank') {
                previewController?.recordVisit();
            }
            options.onPageChange?.();
        }));
        if (typeof ResizeObserver !== 'undefined') {
            const resizeObserver = new ResizeObserver(() => scheduleNativeBoundsSync());
            resizeObserver.observe(frameSlot);
            if (document.body) {
                resizeObserver.observe(document.body);
            }
            disposables.push({ dispose: () => resizeObserver.disconnect() });
        }
        if (typeof MutationObserver !== 'undefined' && document.body) {
            const mutationObserver = new MutationObserver(() => scheduleNativeBoundsSync());
            mutationObserver.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
            });
            disposables.push({ dispose: () => mutationObserver.disconnect() });
        }
        const onViewportChange = (): void => scheduleNativeBoundsSync();
        window.addEventListener('resize', onViewportChange);
        window.addEventListener('scroll', onViewportChange, true);
        disposables.push({
            dispose: () => {
                window.removeEventListener('resize', onViewportChange);
                window.removeEventListener('scroll', onViewportChange, true);
                if (nativeBoundsRaf !== undefined && typeof window.cancelAnimationFrame === 'function') {
                    window.cancelAnimationFrame(nativeBoundsRaf);
                    nativeBoundsRaf = undefined;
                }
            },
        });
    }

    const navigateInternal = (
        url: string,
        navOptions: { readonly hard?: boolean } | undefined,
        source: 'user' | 'programmatic',
    ): void => {
        const next = normalizePreviewNavigateUrl(url);
        if (!isQaapPreviewNavigableUrl(next, window.location.href)) {
            if (!nativeBridge && frameHistory.isApplyingHistoryNav) {
                frameHistory.finishHistoryNav();
                syncHistoryButtons();
            }
            previewNotify(
                { messageService: options.messageService, notify: options.notify },
                nls.localize('qaap/preview/unsupportedScheme', 'The preview only opens http and https addresses.'),
                'warn',
            );
            return;
        }
        if (isQaapIdeShellUrl(next)) {
            if (!nativeBridge && frameHistory.isApplyingHistoryNav) {
                frameHistory.finishHistoryNav();
                syncHistoryButtons();
            }
            previewNotify(
                { messageService: options.messageService, notify: options.notify },
                nls.localize(
                    'qaap/preview/ideShellBlocked',
                    'That URL points to Qaap itself, not your app. Use "Open preview" or enter your application URL.',
                ),
                'warn',
            );
            return;
        }
        currentUrl = next;
        if (source === 'user') {
            urlDraftDirty = false;
        }
        syncUrlInput(sanitizePreviewDisplayUrl(next), source === 'user');
        if (nativeBridge && nativeViewId) {
            if (next && next !== 'about:blank') {
                setFrameLoading(true);
                if (!nativeViewEnsured) {
                    nativeViewEnsured = true;
                    nativeEnsurePromise = nativeBridge.ensureView(nativeViewId, next)
                        .then(() => {
                            scheduleNativeBoundsSync();
                        })
                        .catch(() => undefined);
                } else {
                    void nativeBridge.navigate(nativeViewId, next, navOptions);
                    scheduleNativeBoundsSync();
                }
            } else {
                scheduleNativeBoundsSync();
            }
            previewController?.recordNavigationIntent(url);
            options.onNavigate?.(next, { source });
            return;
        }
        if (!frameHistory.isApplyingHistoryNav) {
            frameHistory.record(sanitizePreviewDisplayUrl(next));
            syncHistoryButtons();
        }
        // Before `src`: sandbox changes only apply to the next navigation.
        blockedFrameGuard.arm(next);
        setFrameLoading(true);
        if (navOptions?.hard) {
            const bust = next.includes('?') ? `${next}&_qaap_cache_bust=${Date.now()}` : `${next}?_qaap_cache_bust=${Date.now()}`;
            frame.src = bust;
        } else {
            frame.src = next;
        }
        previewController?.recordNavigationIntent(url);
        options.onNavigate?.(next, { source });
    };

    const adapter: QaapAgentPreviewChromeHost = {
        getRoot: () => root,
        getFrame: () => frame,
        getCurrentUrl: () => currentUrl,
        getPageTitle: () => {
            if (nativeBridge) {
                return nativeTitle;
            }
            try {
                return frame.contentDocument?.title || undefined;
            } catch {
                return undefined;
            }
        },
        navigate: (url, navOptions) => navigateInternal(url, navOptions, 'user'),
        reload: () => {
            setFrameLoading(true);
            if (nativeBridge && nativeViewId && nativeViewEnsured) {
                void nativeBridge.reload(nativeViewId, false);
                return;
            }
            try {
                frame.contentWindow?.location.reload();
            } catch {
                frame.src = currentUrl;
            }
        },
        hardReload: () => {
            const url = currentUrl.trim();
            if (!url) {
                previewNotify(
                    { messageService: options.messageService, notify: options.notify },
                    nls.localize('qaap/preview/noUrlToReload', 'No URL loaded'),
                    'warn',
                );
                return;
            }
            setFrameLoading(true);
            if (nativeBridge && nativeViewId && nativeViewEnsured) {
                void nativeBridge.reload(nativeViewId, true);
                return;
            }
            const bust = url.includes('?')
                ? `${url}&_qaap_cache_bust=${Date.now()}`
                : `${url}?_qaap_cache_bust=${Date.now()}`;
            try {
                frame.contentWindow?.location.replace(bust);
            } catch {
                frame.src = bust;
            }
        },
        openExternal: () => openExternalUrl(currentUrl),
        copyCurrentUrl: async () => {
            const copied = toPreviewUrlBarDisplayUrl(currentUrl);
            if (options.clipboard) {
                await options.clipboard.writeText(copied);
            } else if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(copied);
            }
            options.messageService?.info(nls.localize('qaap/preview/urlCopied', 'URL copied to clipboard'));
        },
        onPickElement: pickHandler,
        onToggleInspector: inspectorHandler,
    };

    const controller = new QaapAgentPreviewChromeController(adapter, {
        clipboard: options.clipboard,
        messageService: options.messageService,
        notify: options.notify,
        embedded: true,
        maximize: maximizeController,
    });
    previewController = controller;
    controller.attachToolbarControls(toolbar, urlField);
    disposables.push(controller);

    disposables.push(addEventListener(backBtn, 'click', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        if (nativeBridge && nativeViewId && nativeViewEnsured) {
            urlDraftDirty = false;
            void nativeBridge.goBack(nativeViewId);
            return;
        }
        const target = frameHistory.back();
        syncHistoryButtons();
        if (!target) {
            return;
        }
        void adapter.navigate(target);
    }));
    disposables.push(addEventListener(forwardBtn, 'click', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        if (nativeBridge && nativeViewId && nativeViewEnsured) {
            urlDraftDirty = false;
            void nativeBridge.goForward(nativeViewId);
            return;
        }
        const target = frameHistory.forward();
        syncHistoryButtons();
        if (!target) {
            return;
        }
        void adapter.navigate(target);
    }));
    disposables.push(addEventListener(openBtn, 'click', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        adapter.openExternal();
    }));
    disposables.push(addEventListener(urlInput, 'keydown', (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            urlDraftDirty = false;
            controller.toggleHistory(false);
            syncUrlInput(formatUrlForInput(currentUrl), true);
            urlInput.blur();
            return;
        }
        if (e.key === 'Enter') {
            const address = resolveQaapPreviewAddressInput(urlInput.value);
            controller.toggleHistory(false);
            if (address.kind === 'empty') {
                return;
            }
            if (address.kind === 'rejected') {
                previewNotify(
                    { messageService: options.messageService, notify: options.notify },
                    nls.localize('qaap/preview/unsupportedScheme', 'The preview only opens http and https addresses.'),
                    'warn',
                );
                return;
            }
            const typed = address.url;
            // Then leave the field so it shows the URL actually loaded (it never syncs while focused or dirty).
            const go = (target: string): void => {
                urlDraftDirty = false;
                void adapter.navigate(target);
                urlInput.blur();
                syncUrlInput(formatUrlForInput(currentUrl), true);
            };
            if (address.kind === 'search') {
                // Native Electron WebContentsView can load search engines directly (no X-Frame-Options
                // limit); web iframes open results in a real browser tab instead.
                if (nativeBridge) {
                    go(typed);
                    return;
                }
                urlDraftDirty = false;
                openExternalUrl(typed);
                urlInput.blur();
                syncUrlInput(formatUrlForInput(currentUrl), true);
                return;
            }
            if (!options.resolveTypedUrl) {
                go(typed);
                return;
            }
            void options.resolveTypedUrl(normalizePreviewNavigateUrl(typed))
                .catch(() => undefined)
                .then(target => go(target ?? typed));
        }
    }));
    controller.setHistoryCombobox(urlInput);
    disposables.push(addEventListener(urlInput, 'input', () => {
        urlDraftDirty = true;
        controller.updateHistoryPopoverQuery(urlInput.value);
    }));
    disposables.push(addEventListener(urlInput, 'click', () => {
        controller.openHistoryPopover(urlField);
    }));
    disposables.push(addEventListener(urlInput, 'blur', () => {
        const caretPosition = urlInput.selectionEnd ?? urlInput.value.length;
        urlInput.setSelectionRange(caretPosition, caretPosition);
    }));
    // The proxied page announces when it shows content (QAAP_PREVIEW_PAINTED_MESSAGE): end the
    // loading bar there. Only this frame's own window counts; the message carries no data.
    const onPaintedMessage = (event: MessageEvent): void => {
        if (event.source === frame.contentWindow
            && (event.data as { type?: unknown } | undefined)?.type === QAAP_PREVIEW_PAINTED_MESSAGE) {
            setFrameLoading(false);
        }
    };
    window.addEventListener('message', onPaintedMessage);
    disposables.push({ dispose: () => window.removeEventListener('message', onPaintedMessage) });
    disposables.push(addEventListener(frame, 'load', () => {
        setFrameLoading(false);
        try {
            const href = frame.contentWindow?.location.href;
            if (href && href !== 'about:blank') {
                currentUrl = href;
                syncUrlInput(href);
            }
        } catch {
            // Isolated preview hosts redirect a one-time query capability into a host-only cookie.
            // Never leave that capability visible/copyable in the preview URL bar afterwards.
            currentUrl = sanitizePreviewDisplayUrl(currentUrl);
            syncUrlInput(currentUrl);
        }
        if (frameHistory.isApplyingHistoryNav) {
            frameHistory.finishHistoryNav();
        } else if (currentUrl) {
            frameHistory.record(sanitizePreviewDisplayUrl(currentUrl));
        }
        syncHistoryButtons();
        surfaceHandle?.picker.onFrameLoad();
        controller.recordVisit();
        options.onPageChange?.();
    }));

    const api: EmbeddedAgentPreviewChrome = {
        root,
        frame,
        controller,
        setUrl: (url: string) => {
            navigateInternal(url, undefined, 'programmatic');
        },
        setVersion: (version: QaapPreviewVersionLabelSource | undefined) => {
            renderQaapPreviewVersionLabel(versionLabel, version);
        },
        getCurrentUrl: () => currentUrl,
        setPagesProvider: provider => controller.setPagesProvider(provider),
        getPageTitle: () => adapter.getPageTitle(),
        hasUnsavedUrlDraft: () => urlDraftDirty || document.activeElement === urlInput,
        isFrameFocused: () => nativeFocused || document.activeElement === frame,
        navigate: (url: string) => adapter.navigate(url),
        reload: () => adapter.reload(),
        hardReload: () => adapter.hardReload(),
        getNativeViewId: () => nativeViewId,
        ensureNativeViewReady: async (url?: string) => {
            if (!nativeBridge || !nativeViewId) {
                return undefined;
            }
            const target = url ? normalizePreviewNavigateUrl(url) : currentUrl;
            if (!nativeViewEnsured && target && target !== 'about:blank') {
                nativeViewEnsured = true;
                currentUrl = target;
                syncUrlInput(sanitizePreviewDisplayUrl(target));
                nativeEnsurePromise = nativeBridge.ensureView(nativeViewId, target)
                    .then(() => {
                        scheduleNativeBoundsSync();
                    })
                    .catch(() => undefined);
            }
            if (nativeEnsurePromise) {
                await nativeEnsurePromise;
            }
            // Wait one animation frame when the slot has not yet laid out, so WebContentsView
            // receives real non-zero bounds before native click coordinates or capturePage run.
            const rect = frameSlot.getBoundingClientRect();
            if ((rect.width < QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX || rect.height < QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX)
                && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
                await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
            }
            syncNativeBoundsNow();
            return nativeViewEnsured ? nativeViewId : undefined;
        },
        setAgentActivity: (label: string | undefined) => {
            const trimmed = label?.trim();
            if (!trimmed) {
                agentActivityBadge.hidden = true;
                agentActivityText.textContent = '';
                agentActivityBadge.remove();
                toolbar.classList.remove('qaap-mod-agent-controlling');
                root.classList.remove('qaap-mod-agent-controlling');
                return;
            }
            if (agentActivityBadge.parentElement !== toolbar) {
                toolbar.insertBefore(agentActivityBadge, versionLabel);
            }
            agentActivityText.textContent = trimmed;
            agentActivityBadge.title = trimmed;
            agentActivityBadge.hidden = false;
            toolbar.classList.add('qaap-mod-agent-controlling');
            root.classList.add('qaap-mod-agent-controlling');
        },
        dispose: () => {
            if (nativeBridge && nativeViewId && nativeViewEnsured) {
                nativeViewEnsured = false;
                void nativeBridge.destroyView(nativeViewId);
            }
            disposables.dispose();
            host.replaceChildren();
        },
    };

    api.setUrl(options.url);
    return api;
}

function normalizePreviewNavigateUrl(url: string): string {
    const opened = normalizeMiniBrowserOpenUrl(url) || url;
    // A typed `localhost:<port>` maps to the remembered identity preview for that port, if any.
    return normalizePreviewUrlForSameOrigin(resolveRememberedPreviewIdentityUrl(opened));
}

/**
 * True when `url` would load the Qaap IDE shell itself (typing the bare VPS/IDE origin into the
 * preview bar loaded Qaap recursively inside its own preview). Anything on the IDE origin that is
 * not a `/qaap-preview/…` or `/qaap-dev/…` proxied path is the shell or its APIs — never a user
 * app — so the preview refuses to navigate there.
 */
function isQaapIdeShellUrl(url: string): boolean {
    try {
        const parsed = new URL(url, window.location.href);
        if (parsed.origin !== window.location.origin) {
            return false;
        }
        const path = parsed.pathname;
        return !(path.startsWith(`${QAAP_IDENTITY_PREVIEW_PATH_PREFIX}/`) || path.startsWith(`${QAAP_DEV_PREVIEW_PATH_PREFIX}/`));
    } catch {
        return false;
    }
}

function sanitizePreviewDisplayUrl(url: string): string {
    try {
        const parsed = new URL(url, window.location.href);
        parsed.searchParams.delete('qaap_preview_token');
        return parsed.toString();
    } catch {
        return url;
    }
}

export function attachAgentPreviewChromeToMiniBrowserContent(
    content: {
        readonly node: HTMLElement;
        readonly frame: HTMLIFrameElement;
        readonly input: HTMLInputElement;
        go(location: string, options?: { preserveFocus?: boolean; showLoadIndicator?: boolean }): Promise<void>;
        handleRefresh(): void;
        handleOpen(): void;
        frameSrc(): string | undefined;
        startElementPicker(): void;
        commands?: { executeCommand(id: string): Promise<unknown>; isEnabled(id: string): boolean };
    },
    deps: {
        clipboard: ClipboardService;
        messageService: MessageService;
        inspectorToggleCommandId?: string;
    },
): QaapAgentPreviewChromeController {
    let previewController: QaapAgentPreviewChromeController | undefined;
    const host: QaapAgentPreviewChromeHost = {
        getRoot: () => content.node,
        getFrame: () => content.frame,
        getCurrentUrl: () => content.frameSrc() || content.input.value || '',
        getPageTitle: () => {
            try {
                return content.frame.contentDocument?.title || undefined;
            } catch {
                return undefined;
            }
        },
        navigate: (url, options) => {
            const normalized = normalizeMiniBrowserOpenUrl(url) || url;
            previewController?.recordNavigationIntent(url);
            if (options?.hard) {
                const bust = normalized.includes('?')
                    ? `${normalized}&_qaap_cache_bust=${Date.now()}`
                    : `${normalized}?_qaap_cache_bust=${Date.now()}`;
                return content.go(bust, { preserveFocus: false });
            }
            return content.go(normalized, { preserveFocus: false });
        },
        reload: () => content.handleRefresh(),
        hardReload: () => {
            const current = content.frameSrc() || content.input.value;
            if (current) {
                void host.navigate(current, { hard: true });
            } else {
                content.handleRefresh();
            }
        },
        openExternal: () => content.handleOpen(),
        copyCurrentUrl: async () => {
            const url = host.getCurrentUrl();
            if (url) {
                await deps.clipboard.writeText(toPreviewUrlBarDisplayUrl(url));
                deps.messageService.info(nls.localize('qaap/preview/urlCopied', 'URL copied to clipboard'));
            }
        },
        onPickElement: () => content.startElementPicker(),
        onToggleInspector: deps.inspectorToggleCommandId && content.commands
            ? () => {
                const id = deps.inspectorToggleCommandId!;
                if (content.commands!.isEnabled(id)) {
                    void content.commands!.executeCommand(id).catch(() => undefined);
                }
            }
            : undefined,
    };
    const controller = new QaapAgentPreviewChromeController(host, {
        clipboard: deps.clipboard,
        messageService: deps.messageService,
    });
    previewController = controller;
    const toolbar = content.node.querySelector('.theia-mini-browser-toolbar, .theia-mini-browser-toolbar-read-only');
    if (toolbar instanceof HTMLElement) {
        const firstNav = toolbar.querySelector('.theia-mini-browser-previous');
        controller.attachToolbarControls(toolbar, firstNav instanceof HTMLElement ? firstNav : undefined);
    }
    return controller;
}
