// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { Disposable } from '@theia/core/lib/common/disposable';

/** Hides an inactive browser tab panel (the primary preview slot or an extra tab) without destroying its frame. */
export const QAAP_BROWSER_TAB_HIDDEN_CLASS = 'theia-mod-browser-tab-hidden';
/** Per-conversation sessionStorage key prefix for the extra tabs (an F5 in the same tab restores them). */
export const QAAP_BROWSER_TABS_STORAGE_PREFIX = 'qaap.workHub.browserTabs.';
/** Extra tabs a conversation may open next to its project preview. */
export const QAAP_BROWSER_TABS_MAX_EXTRA = 8;
/** Id of the first tab: the project preview (`transcriptEmbeddedPreview`), which cannot be closed. */
export const QAAP_PRIMARY_BROWSER_TAB_ID = 'primary';

const STRIP_CLASS = 'theia-mobile-transcript-browser-tabs';
const LIST_CLASS = 'theia-mobile-transcript-browser-tab-list';
const TAB_CLASS = 'theia-mobile-transcript-browser-tab';
const ADD_CLASS = 'theia-mobile-transcript-browser-tab-add';
/** Class of every browser tab panel in the Browser surface (primary included). */
export const QAAP_BROWSER_TAB_PANEL_CLASS = 'theia-mobile-transcript-browser-tab-panel';
const PANEL_CLASS = QAAP_BROWSER_TAB_PANEL_CLASS;
const PRIMARY_PANEL_CLASS = 'theia-mod-primary-browser-tab';
const PARK_CLASS = 'theia-mobile-transcript-browser-tabs-park';
const URL_INPUT_SELECTOR = '.theia-mini-browser-url-field input';

/** The subset of the embedded preview chrome an extra browser tab needs. */
export interface QaapTranscriptBrowserTabChrome extends Disposable {
    readonly root: HTMLElement;
    readonly frame: HTMLIFrameElement;
    getCurrentUrl(): string;
    getPageTitle?(): string | undefined;
    navigate(url: string): void | Promise<void>;
}

export interface QaapTranscriptBrowserTabChromeRequest {
    readonly scopeId: string;
    readonly tabId: string;
    /** Call on every navigation / page load so the tab label and the persisted URL follow the page. */
    readonly onPageChange: () => void;
}

/** What the Work Hub supplies for the conversation the tabs are attached for. */
export interface QaapTranscriptBrowserTabsBinding {
    /** Label of the project preview tab (project name or page host). */
    readonly primaryLabel: string;
    /** Mounts an empty (about:blank) preview chrome into `host`. */
    createChrome(host: HTMLElement, request: QaapTranscriptBrowserTabChromeRequest): QaapTranscriptBrowserTabChrome;
    /** The active tab changed; `undefined` is the project preview. */
    onDidActivateTab?(chrome: QaapTranscriptBrowserTabChrome | undefined): void;
}

export interface QaapTranscriptBrowserTab {
    readonly id: string;
    /** Host of the chrome; hidden with {@link QAAP_BROWSER_TAB_HIDDEN_CLASS} while another tab is active. */
    readonly panel: HTMLElement;
    readonly chrome: QaapTranscriptBrowserTabChrome;
    /** Last loaded URL ('' for a new, empty tab). */
    lastUrl: string;
    /** Page title when readable. */
    title: string | undefined;
    /** Restored URL still to load; navigated the first time the tab is shown. */
    pendingUrl: string | undefined;
}

interface QaapTranscriptBrowserTabsScope {
    readonly scopeId: string;
    readonly tabs: QaapTranscriptBrowserTab[];
    activeTabId: string;
    binding: QaapTranscriptBrowserTabsBinding;
}

interface QaapTranscriptBrowserTabsPersisted {
    readonly urls: readonly string[];
    /** Index into `urls`, or -1 for the project preview. */
    readonly active: number;
}

export interface QaapTranscriptBrowserTabsOptions {
    /** Defaults to `window.sessionStorage`; never localStorage. */
    readonly storage?: () => Storage | undefined;
}

/**
 * Extra browser tabs of the Work Hub Browser surface, keyed by conversation preview scope id.
 *
 * The surface host gets a fixed layout: a tab strip, the primary panel (the slot the project
 * preview mounts into, unchanged lifecycle) and one panel per extra tab. Switching tabs only toggles
 * {@link QAAP_BROWSER_TAB_HIDDEN_CLASS}; a frame is never destroyed by a switch. When the
 * conversation's preview is suspended the extra panels are parked offscreen and come back on the
 * next {@link attach}.
 */
export class QaapTranscriptBrowserTabs {

    protected readonly scopes = new Map<string, QaapTranscriptBrowserTabsScope>();
    protected attached: { readonly scopeId: string; readonly surfaceHost: HTMLElement } | undefined;
    protected park: HTMLElement | undefined;
    protected tabSequence = 0;

    constructor(protected readonly options: QaapTranscriptBrowserTabsOptions = {}) { }

    /** The Browser surface host whose primary panel is `primaryHost`; `undefined` for a host without the tab layout. */
    static surfaceHostOf(primaryHost: HTMLElement): HTMLElement | undefined {
        return primaryHost.classList.contains(PRIMARY_PANEL_CLASS) ? primaryHost.parentElement ?? undefined : undefined;
    }

    /** Scope currently shown in a surface host. */
    get attachedScopeId(): string | undefined {
        return this.attached?.scopeId;
    }

    tabs(scopeId: string): readonly QaapTranscriptBrowserTab[] {
        return this.scopes.get(scopeId)?.tabs ?? [];
    }

    activeTabId(scopeId: string): string {
        return this.scopes.get(scopeId)?.activeTabId ?? QAAP_PRIMARY_BROWSER_TAB_ID;
    }

    activeTab(scopeId: string): QaapTranscriptBrowserTab | undefined {
        const scope = this.scopes.get(scopeId);
        return scope?.tabs.find(tab => tab.id === scope.activeTabId);
    }

    /**
     * Gives the surface host its tab layout (strip + primary panel) and returns the primary panel,
     * the host the project preview mounts into. Idempotent; content mounted straight into the
     * surface before the layout existed is adopted by the primary panel.
     */
    ensureLayout(surfaceHost: HTMLElement): HTMLElement {
        let strip = directChildWithClass(surfaceHost, STRIP_CLASS);
        let primary = directChildWithClass(surfaceHost, PRIMARY_PANEL_CLASS);
        if (strip && primary) {
            return primary;
        }
        const doc = surfaceHost.ownerDocument;
        if (!primary) {
            primary = doc.createElement('div');
            primary.className = `${PANEL_CLASS} ${PRIMARY_PANEL_CLASS}`;
            primary.setAttribute('role', 'tabpanel');
            const stray = Array.from(surfaceHost.childNodes).filter(node => !(node instanceof HTMLElement)
                || (!node.classList.contains(STRIP_CLASS) && !node.classList.contains(PANEL_CLASS)));
            surfaceHost.insertBefore(primary, strip?.nextSibling ?? surfaceHost.firstChild);
            for (const node of stray) {
                moveKeepingState(primary, node);
            }
        }
        if (!strip) {
            strip = this.createStrip(doc);
            surfaceHost.insertBefore(strip, surfaceHost.firstChild);
        }
        return primary;
    }

    /**
     * Shows `scopeId`'s tabs in `surfaceHost`: parks whatever another conversation left there,
     * restores this conversation's tabs from sessionStorage the first time, renders the strip.
     */
    attach(scopeId: string, surfaceHost: HTMLElement, binding: QaapTranscriptBrowserTabsBinding): void {
        this.ensureLayout(surfaceHost);
        if (this.attached && (this.attached.scopeId !== scopeId || this.attached.surfaceHost !== surfaceHost)) {
            this.detach();
        }
        this.attached = { scopeId, surfaceHost };
        const scope = this.ensureScope(scopeId, binding);
        scope.binding = binding;
        const own = new Set(scope.tabs.map(tab => tab.panel));
        for (const child of Array.from(surfaceHost.children)) {
            if (child instanceof HTMLElement && child.classList.contains(PANEL_CLASS)
                && !child.classList.contains(PRIMARY_PANEL_CLASS) && !own.has(child)) {
                this.parkPanel(child);
            }
        }
        for (const tab of scope.tabs) {
            if (tab.panel.parentElement !== surfaceHost) {
                moveKeepingState(surfaceHost, tab.panel);
            }
        }
        this.applyVisibility(scope);
        this.renderStrip();
    }

    /** Parks the attached conversation's extra tabs offscreen (kept alive) and shows the primary panel. */
    detach(scopeId?: string): void {
        const attached = this.attached;
        if (!attached || (scopeId !== undefined && attached.scopeId !== scopeId)) {
            return;
        }
        this.attached = undefined;
        for (const tab of this.scopes.get(attached.scopeId)?.tabs ?? []) {
            this.parkPanel(tab.panel);
        }
        directChildWithClass(attached.surfaceHost, PRIMARY_PANEL_CLASS)?.classList.remove(QAAP_BROWSER_TAB_HIDDEN_CLASS);
        this.renderStrip(attached.surfaceHost);
    }

    /** Opens a new extra tab (empty unless `url` is given) and activates it; `undefined` at the cap. */
    addTab(scopeId: string, url?: string): QaapTranscriptBrowserTab | undefined {
        const scope = this.scopes.get(scopeId);
        if (!scope || scope.tabs.length >= QAAP_BROWSER_TABS_MAX_EXTRA) {
            return undefined;
        }
        const tab = this.createTab(scope, '');
        scope.tabs.push(tab);
        this.placePanel(scope, tab);
        this.activate(scopeId, tab.id);
        if (url) {
            void this.navigateTab(scopeId, tab.id, url);
        }
        return tab;
    }

    /** Closes an extra tab; the project preview tab cannot be closed. */
    closeTab(scopeId: string, tabId: string): void {
        const scope = this.scopes.get(scopeId);
        const index = scope?.tabs.findIndex(tab => tab.id === tabId) ?? -1;
        if (!scope || index < 0) {
            return;
        }
        const [closed] = scope.tabs.splice(index, 1);
        if (scope.activeTabId === tabId) {
            scope.activeTabId = (scope.tabs[index] ?? scope.tabs[index - 1])?.id ?? QAAP_PRIMARY_BROWSER_TAB_ID;
        }
        this.persist(scope);
        closed.panel.classList.add(QAAP_BROWSER_TAB_HIDDEN_CLASS);
        if (this.isAttached(scopeId)) {
            this.applyVisibility(scope);
            this.renderStrip();
        }
        // After the strip re-render: its mutation must reach the drawer's observer before disposal.
        this.retireTabs([closed]);
        this.notifyActivation(scope);
    }

    /** Activates `tabId` ({@link QAAP_PRIMARY_BROWSER_TAB_ID} for the project preview). */
    activate(scopeId: string, tabId: string): void {
        const scope = this.scopes.get(scopeId);
        if (!scope || (tabId !== QAAP_PRIMARY_BROWSER_TAB_ID && !scope.tabs.some(tab => tab.id === tabId))) {
            return;
        }
        const changed = scope.activeTabId !== tabId;
        scope.activeTabId = tabId;
        this.persist(scope);
        if (this.isAttached(scopeId)) {
            this.applyVisibility(scope);
            this.renderStrip();
        }
        if (changed) {
            this.notifyActivation(scope);
        }
    }

    /**
     * The tab a link opened from the conversation should load in: the active extra tab, or — when the
     * project preview is active, so the dev preview is not hijacked — a new tab (the last extra tab
     * once at the cap). Activates it.
     */
    tabForOpenUrl(scopeId: string): QaapTranscriptBrowserTab | undefined {
        const scope = this.scopes.get(scopeId);
        if (!scope) {
            return undefined;
        }
        const active = this.activeTab(scopeId);
        if (active) {
            return active;
        }
        const added = this.addTab(scopeId);
        if (added) {
            return added;
        }
        const last = scope.tabs[scope.tabs.length - 1];
        if (last) {
            this.activate(scopeId, last.id);
        }
        return last;
    }

    /** Loads `url` in an extra tab. */
    navigateTab(scopeId: string, tabId: string, url: string): void | Promise<void> {
        const scope = this.scopes.get(scopeId);
        const tab = scope?.tabs.find(candidate => candidate.id === tabId);
        if (!scope || !tab) {
            return;
        }
        tab.pendingUrl = undefined;
        tab.lastUrl = url;
        tab.title = undefined;
        this.persist(scope);
        if (this.isAttached(scopeId)) {
            this.renderStrip();
        }
        return tab.chrome.navigate(url);
    }

    /** Releases a conversation's tabs for good (its preview was disposed) and forgets its saved tabs. */
    dispose(scopeId: string): void {
        const scope = this.scopes.get(scopeId);
        if (scope) {
            this.scopes.delete(scopeId);
            for (const tab of scope.tabs) {
                tab.panel.classList.add(QAAP_BROWSER_TAB_HIDDEN_CLASS);
            }
            if (this.attached?.scopeId === scopeId) {
                const surfaceHost = this.attached.surfaceHost;
                this.attached = undefined;
                directChildWithClass(surfaceHost, PRIMARY_PANEL_CLASS)?.classList.remove(QAAP_BROWSER_TAB_HIDDEN_CLASS);
                this.renderStrip(surfaceHost);
            }
            this.retireTabs(scope.tabs);
        }
        try {
            this.storage()?.removeItem(QAAP_BROWSER_TABS_STORAGE_PREFIX + scopeId);
        } catch {
            // Storage blocked: nothing persisted to forget.
        }
    }

    /** Releases every tab with the Work Hub panel; the saved tabs stay so the next panel restores them. */
    disposeAll(): void {
        for (const scope of this.scopes.values()) {
            for (const tab of scope.tabs) {
                tab.chrome.dispose();
                tab.panel.remove();
            }
        }
        this.scopes.clear();
        if (this.attached) {
            const surfaceHost = this.attached.surfaceHost;
            this.attached = undefined;
            directChildWithClass(surfaceHost, PRIMARY_PANEL_CLASS)?.classList.remove(QAAP_BROWSER_TAB_HIDDEN_CLASS);
            this.renderStrip(surfaceHost);
        }
        this.park?.remove();
        this.park = undefined;
    }

    /** Label shown for an extra tab. */
    tabLabel(tab: Pick<QaapTranscriptBrowserTab, 'title' | 'lastUrl'>): string {
        return QaapTranscriptBrowserTabLabel.resolve(tab.title, tab.lastUrl);
    }

    protected isAttached(scopeId: string): boolean {
        return this.attached?.scopeId === scopeId;
    }

    protected storage(): Storage | undefined {
        if (this.options.storage) {
            return this.options.storage();
        }
        try {
            return typeof window === 'undefined' ? undefined : window.sessionStorage;
        } catch {
            return undefined;
        }
    }

    protected ensureScope(scopeId: string, binding: QaapTranscriptBrowserTabsBinding): QaapTranscriptBrowserTabsScope {
        const existing = this.scopes.get(scopeId);
        if (existing) {
            return existing;
        }
        const scope: QaapTranscriptBrowserTabsScope = { scopeId, tabs: [], activeTabId: QAAP_PRIMARY_BROWSER_TAB_ID, binding };
        this.scopes.set(scopeId, scope);
        const persisted = this.readPersisted(scopeId);
        if (persisted) {
            for (const url of persisted.urls) {
                scope.tabs.push(this.createTab(scope, url));
            }
            scope.activeTabId = scope.tabs[persisted.active]?.id ?? QAAP_PRIMARY_BROWSER_TAB_ID;
        }
        return scope;
    }

    protected readPersisted(scopeId: string): QaapTranscriptBrowserTabsPersisted | undefined {
        try {
            const raw = this.storage()?.getItem(QAAP_BROWSER_TABS_STORAGE_PREFIX + scopeId);
            if (!raw) {
                return undefined;
            }
            const parsed = JSON.parse(raw) as { urls?: unknown; active?: unknown };
            if (!Array.isArray(parsed.urls)) {
                return undefined;
            }
            const urls = parsed.urls
                .filter((url): url is string => typeof url === 'string' && (url === '' || isHttpUrl(url)))
                .slice(0, QAAP_BROWSER_TABS_MAX_EXTRA);
            const active = typeof parsed.active === 'number' && Number.isInteger(parsed.active) ? parsed.active : -1;
            return { urls, active: active >= 0 && active < urls.length ? active : -1 };
        } catch {
            return undefined;
        }
    }

    protected persist(scope: QaapTranscriptBrowserTabsScope): void {
        const key = QAAP_BROWSER_TABS_STORAGE_PREFIX + scope.scopeId;
        try {
            const storage = this.storage();
            if (!storage) {
                return;
            }
            if (scope.tabs.length === 0) {
                storage.removeItem(key);
                return;
            }
            const persisted: QaapTranscriptBrowserTabsPersisted = {
                urls: scope.tabs.map(tab => isHttpUrl(tab.lastUrl) ? tab.lastUrl : ''),
                active: scope.tabs.findIndex(tab => tab.id === scope.activeTabId),
            };
            storage.setItem(key, JSON.stringify(persisted));
        } catch {
            // Storage full or blocked: the tabs simply do not survive a reload.
        }
    }

    protected createTab(scope: QaapTranscriptBrowserTabsScope, url: string): QaapTranscriptBrowserTab {
        const doc = this.attached?.surfaceHost.ownerDocument ?? document;
        const id = `browser-tab-${++this.tabSequence}`;
        const panel = doc.createElement('div');
        panel.className = `${PANEL_CLASS} ${QAAP_BROWSER_TAB_HIDDEN_CLASS}`;
        panel.dataset.browserTabId = id;
        panel.setAttribute('role', 'tabpanel');
        const scopeId = scope.scopeId;
        const chrome = scope.binding.createChrome(panel, {
            scopeId,
            tabId: id,
            onPageChange: () => this.handlePageChange(scopeId, id),
        });
        return { id, panel, chrome, lastUrl: url, title: undefined, pendingUrl: url || undefined };
    }

    protected handlePageChange(scopeId: string, tabId: string): void {
        const scope = this.scopes.get(scopeId);
        const tab = scope?.tabs.find(candidate => candidate.id === tabId);
        if (!scope || !tab) {
            return;
        }
        const url = tab.chrome.getCurrentUrl().trim();
        if (url && url !== 'about:blank') {
            tab.lastUrl = url;
        }
        let title: string | undefined;
        try {
            title = tab.chrome.getPageTitle?.();
        } catch {
            title = undefined;
        }
        tab.title = title?.trim() || undefined;
        this.persist(scope);
        if (this.isAttached(scopeId)) {
            this.renderStrip();
        }
    }

    protected placePanel(scope: QaapTranscriptBrowserTabsScope, tab: QaapTranscriptBrowserTab): void {
        if (this.attached?.scopeId === scope.scopeId) {
            this.attached.surfaceHost.append(tab.panel);
        } else {
            this.parkPanel(tab.panel);
        }
    }

    protected parkPanel(panel: HTMLElement): void {
        const doc = panel.ownerDocument;
        if (!this.park || this.park.ownerDocument !== doc || !this.park.isConnected) {
            this.park?.remove();
            const park = doc.createElement('div');
            park.className = PARK_CLASS;
            park.hidden = true;
            park.setAttribute('aria-hidden', 'true');
            doc.body.append(park);
            this.park = park;
        }
        if (panel.parentElement !== this.park) {
            moveKeepingState(this.park, panel);
        }
    }

    /**
     * Disposes hidden panels after the mutation observers of the current task ran, so a drawer that
     * promoted a retired tab's toolbar into its header can hand it back to its panel first.
     */
    protected retireTabs(tabs: readonly QaapTranscriptBrowserTab[]): void {
        queueMicrotask(() => {
            for (const tab of tabs) {
                tab.chrome.dispose();
                tab.panel.remove();
            }
        });
    }

    protected applyVisibility(scope: QaapTranscriptBrowserTabsScope): void {
        const surfaceHost = this.attached?.scopeId === scope.scopeId ? this.attached.surfaceHost : undefined;
        if (!surfaceHost) {
            return;
        }
        directChildWithClass(surfaceHost, PRIMARY_PANEL_CLASS)
            ?.classList.toggle(QAAP_BROWSER_TAB_HIDDEN_CLASS, scope.activeTabId !== QAAP_PRIMARY_BROWSER_TAB_ID);
        for (const tab of scope.tabs) {
            const active = tab.id === scope.activeTabId;
            tab.panel.classList.toggle(QAAP_BROWSER_TAB_HIDDEN_CLASS, !active);
            if (active && tab.pendingUrl) {
                const url = tab.pendingUrl;
                tab.pendingUrl = undefined;
                void tab.chrome.navigate(url);
            }
        }
    }

    protected notifyActivation(scope: QaapTranscriptBrowserTabsScope): void {
        const active = scope.tabs.find(tab => tab.id === scope.activeTabId);
        scope.binding.onDidActivateTab?.(active?.chrome);
    }

    protected createStrip(doc: Document): HTMLElement {
        const strip = doc.createElement('div');
        strip.className = STRIP_CLASS;
        strip.hidden = true;
        const list = doc.createElement('div');
        list.className = LIST_CLASS;
        list.setAttribute('role', 'tablist');
        list.setAttribute('aria-label', nls.localize('qaap/mobileProjects/browserTabs', 'Browser tabs'));
        const add = doc.createElement('button');
        add.type = 'button';
        add.className = `${ADD_CLASS} codicon codicon-add`;
        add.title = nls.localize('qaap/mobileProjects/browserTabNew', 'New browser tab');
        add.setAttribute('aria-label', add.title);
        add.addEventListener('click', () => {
            const scopeId = this.attached?.scopeId;
            const tab = scopeId !== undefined ? this.addTab(scopeId) : undefined;
            if (tab) {
                this.focusUrlField(tab);
            }
        });
        // `+` sits right after the last tab, like a browser's new-tab button.
        strip.append(list, add);
        return strip;
    }

    /** Focuses the new tab's address bar once a drawer had the chance to move its toolbar. */
    protected focusUrlField(tab: QaapTranscriptBrowserTab): void {
        const input = tab.panel.querySelector<HTMLInputElement>(URL_INPUT_SELECTOR);
        const win = tab.panel.ownerDocument.defaultView;
        if (!input || !win) {
            return;
        }
        win.requestAnimationFrame(() => input.focus());
    }

    /** Renders the strip of `surfaceHost` (default: the attached one); hidden while no conversation is attached. */
    protected renderStrip(surfaceHost: HTMLElement | undefined = this.attached?.surfaceHost): void {
        const strip = surfaceHost && directChildWithClass(surfaceHost, STRIP_CLASS);
        const list = strip?.querySelector<HTMLElement>(`.${LIST_CLASS}`);
        const add = strip?.querySelector<HTMLButtonElement>(`.${ADD_CLASS}`);
        if (!strip || !list || !add) {
            return;
        }
        const scope = this.attached?.surfaceHost === surfaceHost ? this.scopes.get(this.attached.scopeId) : undefined;
        if (!scope) {
            strip.hidden = true;
            list.replaceChildren();
            delete strip.dataset.signature;
            return;
        }
        const entries = [
            { id: QAAP_PRIMARY_BROWSER_TAB_ID, label: scope.binding.primaryLabel || QaapTranscriptBrowserTabLabel.previewLabel() },
            ...scope.tabs.map(tab => ({ id: tab.id, label: this.tabLabel(tab) })),
        ];
        // Re-rendering on every conversation refresh would drop hover / keyboard focus on the tabs.
        const signature = JSON.stringify([scope.scopeId, scope.activeTabId, entries]);
        strip.hidden = false;
        add.disabled = scope.tabs.length >= QAAP_BROWSER_TABS_MAX_EXTRA;
        if (strip.dataset.signature === signature) {
            return;
        }
        strip.dataset.signature = signature;
        const doc = strip.ownerDocument;
        list.replaceChildren(...entries.map(entry => this.createTabElement(doc, scope.scopeId, entry.id, entry.label,
            entry.id === scope.activeTabId)));
    }

    protected createTabElement(doc: Document, scopeId: string, tabId: string, label: string, active: boolean): HTMLElement {
        const primary = tabId === QAAP_PRIMARY_BROWSER_TAB_ID;
        // Close stays a sibling-level control inside a div tab: a button nested in a button is invalid
        // HTML and misbehaves in Safari/WebKit (same structure as the terminal tabs).
        const tab = doc.createElement('div');
        tab.className = TAB_CLASS;
        tab.classList.toggle('theia-mod-active', active);
        tab.classList.toggle('theia-mod-primary', primary);
        tab.dataset.browserTabId = tabId;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = 0;
        tab.title = label;
        const activate = (): void => this.activate(scopeId, tabId);
        tab.addEventListener('click', activate);
        tab.addEventListener('keydown', event => {
            // Only keys on the tab itself: Enter/Space on the close button must reach its own click.
            if (event.target !== tab) {
                return;
            }
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                activate();
            }
        });
        const icon = doc.createElement('span');
        icon.className = `${TAB_CLASS}-icon codicon ${primary ? 'codicon-play-circle' : 'codicon-globe'}`;
        icon.setAttribute('aria-hidden', 'true');
        const text = doc.createElement('span');
        text.className = `${TAB_CLASS}-label`;
        text.textContent = label;
        tab.append(icon, text);
        if (!primary) {
            const close = doc.createElement('button');
            close.type = 'button';
            close.className = `${TAB_CLASS}-close codicon codicon-close`;
            close.title = nls.localize('qaap/mobileProjects/browserTabClose', 'Close tab');
            close.setAttribute('aria-label', close.title);
            close.addEventListener('click', event => {
                event.stopPropagation();
                this.closeTab(scopeId, tabId);
            });
            tab.append(close);
        }
        return tab;
    }
}

export namespace QaapTranscriptBrowserTabLabel {
    /** Page title when readable, else the URL host, else "New tab". */
    export function resolve(title: string | undefined, url: string | undefined): string {
        const trimmedTitle = title?.trim();
        if (trimmedTitle && trimmedTitle !== 'about:blank') {
            return trimmedTitle;
        }
        const host = urlHost(url);
        return host ?? nls.localize('qaap/mobileProjects/browserTabUntitled', 'New tab');
    }

    /** Host of an http(s) URL; `undefined` for anything else. */
    export function urlHost(url: string | undefined): string | undefined {
        if (!url || !isHttpUrl(url)) {
            return undefined;
        }
        try {
            return new URL(url).host || undefined;
        } catch {
            return undefined;
        }
    }

    /** Fallback label of the project preview tab. */
    export function previewLabel(): string {
        return nls.localizeByDefault('Preview');
    }
}

function isHttpUrl(url: string): boolean {
    return /^https?:\/\//i.test(url.trim());
}

function directChildWithClass(parent: HTMLElement, className: string): HTMLElement | undefined {
    for (const child of Array.from(parent.children)) {
        if (child instanceof HTMLElement && child.classList.contains(className)) {
            return child;
        }
    }
    return undefined;
}

/**
 * Moves a node without reloading the frames inside it: `moveBefore` keeps their state when both ends
 * are in the document; otherwise this falls back to a plain append.
 */
function moveKeepingState(parent: HTMLElement, node: Node): void {
    const atomicMove = (parent as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore;
    if (typeof atomicMove === 'function' && parent.isConnected && node.isConnected) {
        try {
            atomicMove.call(parent, node, null);
            return;
        } catch {
            // A move the browser refuses falls back to append.
        }
    }
    parent.appendChild(node);
}
