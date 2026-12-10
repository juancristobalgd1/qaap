// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import type {
    QaapInstalledPluginDTO,
    QaapPluginCatalogEntryDTO,
    QaapPluginCatalogTab,
    QaapPluginComponentDetails,
    QaapPluginDetailsDTO,
    QaapPluginMarketplaceDTO,
} from '../common/qaap-plugin-types';
import { QaapPluginDisplayName } from '../common/qaap-plugin-display-name';
import { createQaapPluginIcon } from './qaap-plugin-icon';
import { QaapPluginsClient } from './qaap-plugins-client';
import { fireQaapPluginsInstalledChanged } from './qaap-plugins-installed-changed';
import { getQaapPluginsPageHosts, type QaapPluginsPageHost } from './qaap-plugins-page-host';
import {
    QAAP_PLUGINS_SECTION_VISIBLE_LIMIT,
    filterCatalogEntries,
    githubCommitUrl,
    groupCatalogEntriesBySection,
    shortSha,
} from './qaap-plugins-catalog-view';

export type QaapPluginsPageView = 'browse' | 'manage';

/** The community catalog's marketplace name, which the Community tab turns on. */
const COMMUNITY_MARKETPLACE = 'claude-plugins-community';
const SEARCH_DEBOUNCE_MS = 150;
const TABS: ReadonlyArray<QaapPluginCatalogTab> = ['public', 'community', 'personal'];

interface QaapPluginsPageState {
    view: QaapPluginsPageView;
    tab: QaapPluginCatalogTab;
    query: string;
    loading: boolean;
    loadError?: string;
    marketplaces: QaapPluginMarketplaceDTO[];
    entries: QaapPluginCatalogEntryDTO[];
    installed: QaapInstalledPluginDTO[];
    busy: Set<string>;
    expanded: Set<string>;
    refreshing: boolean;
    adding: boolean;
    addError?: string;
    addBusy: boolean;
    addMenuOpen: boolean;
    /** Plugin id (`name@marketplace`) whose details are shown, or `undefined` for the list. */
    detailId?: string;
    details?: QaapPluginDetailsDTO;
    detailsError?: string;
}

/**
 * The plugin marketplace page (ZCode-style): Public / Community / Personal catalogs, install, enable, update and
 * uninstall, and the Manage view. It is a page, not a modal: it mounts into the host's center column (the Work Hub
 * registers it with {@link setQaapPluginsPageHost}), with no backdrop and no focus trap. Plain DOM. One instance; the
 * `qaap.plugins.openMarketplace` command shows it. Every mutation reloads the lists from the backend.
 */
@injectable()
export class QaapPluginsMarketplacePage {

    @inject(QaapPluginsClient)
    protected readonly client: QaapPluginsClient;

    @inject(MessageService)
    protected readonly messages: MessageService;

    /** The page element while it is on screen, and the host it is mounted in (`undefined` over the app). */
    protected page: HTMLElement | undefined;
    protected mountedHost: QaapPluginsPageHost | undefined;
    protected headerTitle: HTMLElement | undefined;
    protected toolbar: HTMLElement | undefined;
    protected tabList: HTMLElement | undefined;
    protected searchInput: HTMLInputElement | undefined;
    protected body: HTMLElement | undefined;
    protected header: HTMLElement | undefined;
    protected searchTimer: ReturnType<typeof setTimeout> | undefined;
    protected scrollTop = 0;
    protected listScrollTop = 0;
    protected detailsRequest = 0;
    protected readonly visibilityEmitter = new Emitter<boolean>();
    /** Fires with the new visibility when the page shows or hides. */
    readonly onDidChangeVisibility: Event<boolean> = this.visibilityEmitter.event;

    protected state: QaapPluginsPageState = QaapPluginsMarketplacePage.initialState('browse');

    static initialState(view: QaapPluginsPageView): QaapPluginsPageState {
        return {
            view,
            tab: 'public',
            query: '',
            loading: true,
            marketplaces: [],
            entries: [],
            installed: [],
            busy: new Set<string>(),
            expanded: new Set<string>(),
            refreshing: false,
            adding: false,
            addBusy: false,
            addMenuOpen: false,
        };
    }

    /** `true` while the page is on screen. */
    isVisible(): boolean {
        return this.page !== undefined;
    }

    /**
     * Shows the page on `view`, with the details of `pluginId` when given, in the host's center column (or over the
     * app when no host is on screen). Showing a page that is already visible switches its view instead.
     */
    show(view: QaapPluginsPageView = 'browse', pluginId?: string): void {
        if (this.page) {
            this.setView(view);
            if (pluginId !== undefined) {
                this.openDetails(pluginId);
            }
            return;
        }
        this.state = QaapPluginsMarketplacePage.initialState(view);
        this.scrollTop = 0;
        this.listScrollTop = 0;
        this.build();
        const page = this.page!;
        this.mountedHost = undefined;
        for (const host of getQaapPluginsPageHosts()) {
            const mount = host.resolveMount();
            if (mount) {
                mount.append(page);
                this.mountedHost = host;
                break;
            }
        }
        if (!this.mountedHost) {
            page.classList.add('qaap-plugins-page-standalone');
            document.body.append(page);
        }
        this.render();
        void this.reload();
        if (pluginId) {
            this.openDetails(pluginId);
        }
        this.mountedHost?.onDidChangeVisibility(true);
        this.visibilityEmitter.fire(true);
    }

    /** Takes the page off screen and drops its state; the next show starts from the browse view. */
    hide(): void {
        if (!this.page) {
            return;
        }
        if (this.searchTimer !== undefined) {
            clearTimeout(this.searchTimer);
            this.searchTimer = undefined;
        }
        this.page.remove();
        this.detailsRequest++;
        this.page = undefined;
        const host = this.mountedHost;
        this.mountedHost = undefined;
        this.headerTitle = undefined;
        this.toolbar = undefined;
        this.tabList = undefined;
        this.searchInput = undefined;
        this.body = undefined;
        this.header = undefined;
        host?.onDidChangeVisibility(false);
        this.visibilityEmitter.fire(false);
    }

    /** Switches between the browse and manage views of the open page. */
    setView(view: QaapPluginsPageView): void {
        this.state.view = view;
        this.state.detailId = undefined;
        this.detailsRequest++;
        this.scrollTop = 0;
        this.render();
    }

    /** Asks the user before an uninstall or a marketplace removal. Replaceable in tests. */
    protected async confirm(message: string, title: string, ok: string): Promise<boolean> {
        const result = await new ConfirmDialog({
            title,
            msg: message,
            ok,
            cancel: nls.localize('qaap/plugins/cancel', 'Cancel'),
        }).open();
        return result === true;
    }

    // ----- Loading and actions --------------------------------------------------------------------------------------

    /** Reloads marketplaces, catalog and installed plugins. Errors show in the body, never reject. */
    protected async reload(): Promise<void> {
        const state = this.state;
        state.loading = true;
        state.loadError = undefined;
        this.render();
        try {
            const [marketplaces, entries, installed] = await Promise.all([
                this.client.listMarketplaces(),
                this.client.catalog(),
                this.client.listInstalled(),
            ]);
            state.marketplaces = marketplaces;
            state.entries = entries;
            state.installed = installed;
        } catch (error) {
            state.loadError = QaapUserFacingErrors.toMessage(error, nls.localize('qaap/plugins/loadFailed', 'The plugins could not be loaded.'));
        } finally {
            state.loading = false;
            if (state === this.state) {
                this.render();
            }
        }
    }

    /** Refreshes the enabled marketplaces of the current tab, then the catalog. Per-marketplace errors stay inline. */
    protected async refreshCurrentTab(): Promise<void> {
        if (this.state.refreshing) {
            return;
        }
        this.state.refreshing = true;
        this.render();
        const targets = this.state.marketplaces.filter(marketplace => marketplace.enabled && marketplace.tab === this.state.tab);
        await Promise.all(targets.map(async marketplace => {
            try {
                const updated = await this.client.refreshMarketplace(marketplace.name);
                this.replaceMarketplace(updated);
            } catch (error) {
                this.replaceMarketplace({ ...marketplace, error: QaapUserFacingErrors.toMessage(error) });
            }
        }));
        this.state.refreshing = false;
        await this.reload();
    }

    protected replaceMarketplace(updated: QaapPluginMarketplaceDTO): void {
        this.state.marketplaces = this.state.marketplaces.map(item => item.name === updated.name ? updated : item);
    }

    /** Runs a plugin action with the entry busy, then reloads. Failures show as a message with the server text. */
    protected async runPluginAction(pluginId: string, action: () => Promise<unknown>): Promise<void> {
        const state = this.state;
        state.busy.add(pluginId);
        this.render();
        try {
            await action();
        } catch (error) {
            void this.messages.error(QaapUserFacingErrors.toMessage(error, nls.localize('qaap/plugins/actionFailed', 'The plugin action failed.')));
        } finally {
            state.busy.delete(pluginId);
            fireQaapPluginsInstalledChanged();
            if (state === this.state && this.page) {
                await this.reload();
                if (state.detailId === pluginId) {
                    void this.loadDetails(pluginId);
                }
            }
        }
    }

    protected async submitAddMarketplace(source: string, ref: string): Promise<void> {
        const trimmed = source.trim();
        if (!trimmed) {
            this.state.addError = nls.localize('qaap/plugins/addSourceRequired', 'Enter owner/repo or a GitHub URL.');
            this.render();
            return;
        }
        this.state.addBusy = true;
        this.state.addError = undefined;
        this.render();
        try {
            await this.client.addMarketplace({ source: trimmed, ...(ref.trim() ? { ref: ref.trim() } : {}) });
            this.state.adding = false;
            this.state.addBusy = false;
            this.state.tab = 'personal';
            await this.reload();
        } catch (error) {
            this.state.addBusy = false;
            this.state.addError = QaapUserFacingErrors.toMessage(error);
            this.render();
        }
    }

    // ----- Rendering ------------------------------------------------------------------------------------------------

    protected build(): void {
        const page = document.createElement('section');
        page.className = 'qaap-plugins-page';
        page.setAttribute('aria-labelledby', 'qaap-plugins-page-title');

        this.header = document.createElement('div');
        this.header.className = 'qaap-plugins-header';

        this.headerTitle = document.createElement('h2');
        this.headerTitle.id = 'qaap-plugins-page-title';
        this.headerTitle.className = 'qaap-plugins-title';
        this.headerTitle.textContent = nls.localize('qaap/plugins/title', 'Plugins');

        this.tabList = document.createElement('div');
        this.tabList.className = 'qaap-plugins-tabs';
        this.tabList.setAttribute('role', 'tablist');
        this.tabList.setAttribute('aria-label', nls.localize('qaap/plugins/tabsLabel', 'Marketplaces'));

        const searchWrap = document.createElement('div');
        searchWrap.className = 'qaap-plugins-search';
        this.searchInput = document.createElement('input');
        this.searchInput.type = 'search';
        this.searchInput.className = 'qaap-plugins-search-input';
        this.searchInput.placeholder = nls.localize('qaap/plugins/searchPlaceholder', 'Search plugins');
        this.searchInput.setAttribute('aria-label', this.searchInput.placeholder);
        this.searchInput.addEventListener('input', () => {
            if (this.searchTimer !== undefined) {
                clearTimeout(this.searchTimer);
            }
            this.searchTimer = setTimeout(() => {
                this.searchTimer = undefined;
                this.state.query = this.searchInput?.value ?? '';
                this.renderBody();
            }, SEARCH_DEBOUNCE_MS);
        });
        searchWrap.append(this.searchInput);

        this.body = document.createElement('div');
        this.body.className = 'qaap-plugins-body';
        this.body.setAttribute('role', 'tabpanel');
        this.body.addEventListener('scroll', () => {
            this.scrollTop = this.body?.scrollTop ?? 0;
        });

        this.toolbar = document.createElement('div');
        this.toolbar.className = 'qaap-plugins-toolbar';
        this.toolbar.append(this.tabList, searchWrap);

        page.append(this.header, this.toolbar, this.body);
        this.page = page;
    }

    protected render(): void {
        if (!this.page) {
            return;
        }
        this.renderHeader();
        this.renderTabs();
        this.renderBody();
    }

    protected renderHeader(): void {
        if (!this.header) {
            return;
        }
        this.header.hidden = this.state.detailId !== undefined;
        if (this.toolbar) {
            this.toolbar.hidden = this.header.hidden || this.state.view === 'manage';
        }
        this.page?.querySelector('.qaap-plugins-add-form')?.remove();
        if (this.header.hidden) {
            return;
        }
        const refresh = this.iconButton(
            'codicon-refresh',
            nls.localize('qaap/plugins/refresh', 'Refresh'),
            () => { void this.refreshCurrentTab(); },
            this.state.refreshing || this.state.view === 'manage',
        );
        refresh.classList.toggle('qaap-plugins-spinning', this.state.refreshing);

        const addWrap = document.createElement('div');
        addWrap.className = 'qaap-plugins-add';
        const addButton = this.textButton(nls.localize('qaap/plugins/addMenu', 'Add ▾'), () => {
            this.state.addMenuOpen = !this.state.addMenuOpen;
            this.render();
        });
        addButton.classList.add('qaap-plugins-add-button');
        addButton.setAttribute('aria-haspopup', 'menu');
        addButton.setAttribute('aria-expanded', String(this.state.addMenuOpen));
        addWrap.append(addButton);
        if (this.state.addMenuOpen) {
            const menu = document.createElement('div');
            menu.className = 'qaap-plugins-add-menu';
            menu.setAttribute('role', 'menu');
            const item = this.textButton(nls.localize('qaap/plugins/addFromGithub', 'Add marketplace from GitHub…'), () => {
                this.state.addMenuOpen = false;
                this.state.adding = true;
                this.state.addError = undefined;
                this.render();
            });
            item.className = 'qaap-plugins-add-menu-item';
            item.setAttribute('role', 'menuitem');
            menu.append(item);
            addWrap.append(menu);
        }

        const primary = this.textButton(
            this.state.view === 'manage'
                ? nls.localize('qaap/plugins/browsePlugins', 'Browse plugins')
                : nls.localize('qaap/plugins/managePlugins', 'Manage plugins'),
            () => this.setView(this.state.view === 'manage' ? 'browse' : 'manage'),
        );
        primary.classList.add('qaap-plugins-primary');
        primary.setAttribute('aria-pressed', String(this.state.view === 'manage'));

        this.header.replaceChildren(this.headerTitle!, refresh, addWrap, primary);

        if (this.state.adding) {
            this.header.after(this.renderAddForm());
        }

        if (this.searchInput) {
            this.searchInput.hidden = this.state.view === 'manage' || this.state.detailId !== undefined;
        }
        if (this.tabList) {
            this.tabList.hidden = this.state.view === 'manage' || this.state.detailId !== undefined;
        }
        if (this.toolbar) {
            this.toolbar.hidden = this.state.view === 'manage' || this.state.detailId !== undefined;
        }
    }

    protected renderAddForm(): HTMLElement {
        const form = document.createElement('form');
        form.className = 'qaap-plugins-add-form';
        form.noValidate = true;
        const source = document.createElement('input');
        source.type = 'text';
        source.className = 'qaap-plugins-add-source';
        source.placeholder = nls.localize('qaap/plugins/addSourcePlaceholder', 'owner/repo or https://github.com/owner/repo');
        source.setAttribute('aria-label', nls.localize('qaap/plugins/addSourceLabel', 'Marketplace repository'));
        const ref = document.createElement('input');
        ref.type = 'text';
        ref.className = 'qaap-plugins-add-ref';
        ref.placeholder = nls.localize('qaap/plugins/addRefPlaceholder', 'Branch, tag or commit (optional)');
        ref.setAttribute('aria-label', nls.localize('qaap/plugins/addRefLabel', 'Ref (optional)'));
        const submit = this.textButton(nls.localize('qaap/plugins/addSubmit', 'Add marketplace'), () => undefined);
        submit.type = 'submit';
        submit.classList.add('qaap-plugins-primary');
        submit.disabled = this.state.addBusy;
        const cancel = this.textButton(nls.localize('qaap/plugins/cancel', 'Cancel'), () => {
            this.state.adding = false;
            this.render();
        });
        cancel.type = 'button';
        const error = document.createElement('div');
        error.className = 'qaap-plugins-add-error';
        error.setAttribute('role', 'alert');
        error.textContent = this.state.addError ?? '';
        error.hidden = !this.state.addError;
        form.append(source, ref, submit, cancel, error);
        form.addEventListener('submit', event => {
            event.preventDefault();
            void this.submitAddMarketplace(source.value, ref.value);
        });
        queueMicrotask(() => source.focus());
        return form;
    }

    protected renderTabs(): void {
        if (!this.tabList) {
            return;
        }
        const labels: Record<QaapPluginCatalogTab, string> = {
            public: nls.localize('qaap/plugins/tabPublic', 'Public'),
            community: nls.localize('qaap/plugins/tabCommunity', 'Community'),
            personal: nls.localize('qaap/plugins/tabPersonal', 'Personal'),
        };
        this.tabList.replaceChildren(...TABS.map(tab => {
            const selected = tab === this.state.tab;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'qaap-plugins-tab';
            button.classList.toggle('qaap-plugins-tab-selected', selected);
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', String(selected));
            button.textContent = labels[tab];
            button.addEventListener('click', () => {
                this.state.tab = tab;
                this.state.detailId = undefined;
                this.scrollTop = 0;
                this.render();
            });
            return button;
        }));
    }

    protected renderBody(): void {
        if (!this.body) {
            return;
        }
        const body = this.body;
        body.replaceChildren();
        if (this.state.loading && this.state.entries.length === 0) {
            body.append(this.renderSkeleton());
        } else if (this.state.loadError) {
            body.append(this.renderEmpty(this.state.loadError, true));
        } else if (this.state.detailId !== undefined) {
            body.append(this.renderDetails(this.state.detailId));
        } else if (this.state.view === 'manage') {
            body.append(this.renderManage());
        } else {
            body.append(...this.renderBrowse());
        }
        // A re-render keeps the scroll position; the list only changes what it shows.
        body.scrollTop = this.scrollTop;
    }

    protected renderSkeleton(): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-plugins-grid';
        wrap.setAttribute('aria-busy', 'true');
        for (let index = 0; index < 6; index++) {
            const row = document.createElement('div');
            row.className = 'qaap-plugins-row qaap-plugins-row-skeleton q-skeleton';
            wrap.append(row);
        }
        return wrap;
    }

    protected renderEmpty(message: string, retry: boolean): HTMLElement {
        const card = document.createElement('div');
        card.className = 'qaap-plugins-empty q-empty';
        const text = document.createElement('p');
        text.textContent = message;
        card.append(text);
        if (retry) {
            card.append(this.textButton(nls.localize('qaap/plugins/retry', 'Try again'), () => { void this.reload(); }));
        }
        return card;
    }

    protected renderBrowse(): HTMLElement[] {
        const communityOff = this.state.tab === 'community' && !this.isMarketplaceEnabled(COMMUNITY_MARKETPLACE);
        const nodes: HTMLElement[] = [];
        if (this.state.tab === 'personal') {
            nodes.push(this.renderPersonalChips());
        }
        const tabMarketplaces = new Set(this.state.marketplaces.filter(item => item.tab === this.state.tab).map(item => item.name));
        const officeApps = this.state.tab === 'public' || this.state.tab === 'community';
        const inTab = this.state.entries.filter(entry => entry.bundled ? officeApps : !communityOff && tabMarketplaces.has(entry.marketplace));
        const matches = filterCatalogEntries(inTab, this.state.query);
        if (matches.length === 0) {
            if (communityOff && this.state.query.trim() === '') {
                return [this.renderCommunityOff()];
            }
            if (this.state.tab === 'personal' && this.state.query.trim() === '') {
                nodes.push(this.renderEmpty(nls.localize('qaap/plugins/personalEmpty', 'Add a marketplace from GitHub to see its plugins here.'), false));
                nodes[nodes.length - 1].append(this.textButton(nls.localize('qaap/plugins/add', 'Add'), () => {
                    this.state.adding = true;
                    this.render();
                }));
            } else {
                nodes.push(this.renderEmpty(nls.localize('qaap/plugins/noMatches', 'No plugins match your search.'), false));
            }
            return nodes;
        }
        const bundled = matches.filter(entry => entry.bundled);
        if (bundled.length) {
            nodes.push(this.renderSection('bundled-apps', nls.localize('qaap/plugins/officeAppsCategory', 'Office apps'), bundled));
        }
        for (const section of groupCatalogEntriesBySection(matches.filter(entry => !entry.bundled))) {
            nodes.push(this.renderSection(section.id, section.title, section.entries));
        }
        if (communityOff && this.state.query.trim() === '') {
            nodes.push(this.renderCommunityOff());
        }
        return nodes;
    }

    protected renderCommunityOff(): HTMLElement {
        const card = document.createElement('div');
        card.className = 'qaap-plugins-empty qaap-plugins-community-off q-empty';
        const title = document.createElement('h3');
        title.textContent = nls.localize('qaap/plugins/communityOffTitle', 'The community catalog is off');
        const text = document.createElement('p');
        text.textContent = nls.localize('qaap/plugins/communityOffText', 'Community plugins are not reviewed by Qaaq. Turn it on to browse them.');
        const turnOn = this.textButton(nls.localize('qaap/plugins/communityTurnOn', 'Turn on'), () => {
            void this.runMarketplaceAction(COMMUNITY_MARKETPLACE, () => this.client.setMarketplaceEnabled(COMMUNITY_MARKETPLACE, true));
        });
        turnOn.classList.add('qaap-plugins-primary');
        card.append(title, text, turnOn);
        return card;
    }

    protected async runMarketplaceAction(name: string, action: () => Promise<unknown>): Promise<void> {
        try {
            await action();
        } catch (error) {
            void this.messages.error(QaapUserFacingErrors.toMessage(error));
        }
        await this.reload();
        if (this.state.marketplaces.some(item => item.name === name)) {
            this.render();
        }
    }

    protected renderPersonalChips(): HTMLElement {
        const strip = document.createElement('div');
        strip.className = 'qaap-plugins-chips';
        const personal = this.state.marketplaces.filter(item => item.tab === 'personal');
        for (const marketplace of personal) {
            const chip = document.createElement('div');
            chip.className = 'qaap-plugins-chip';
            const name = document.createElement('span');
            name.className = 'qaap-plugins-chip-name';
            name.textContent = marketplace.name;
            name.title = marketplace.source;
            chip.append(name);
            if (marketplace.error) {
                const error = document.createElement('span');
                error.className = 'qaap-plugins-chip-error';
                error.textContent = marketplace.error;
                error.title = marketplace.error;
                chip.append(error);
            }
            chip.append(
                this.iconButton('codicon-refresh', nls.localize('qaap/plugins/refreshMarketplace', 'Refresh {0}', marketplace.name), () => {
                    void this.runMarketplaceAction(marketplace.name, async () => this.replaceMarketplace(await this.client.refreshMarketplace(marketplace.name)));
                }, false),
                this.iconButton('codicon-trash', nls.localize('qaap/plugins/removeMarketplace', 'Remove {0}', marketplace.name), () => {
                    void this.removeMarketplace(marketplace);
                }, false),
            );
            strip.append(chip);
        }
        return strip;
    }

    protected async removeMarketplace(marketplace: QaapPluginMarketplaceDTO): Promise<void> {
        const confirmed = await this.confirm(
            nls.localize('qaap/plugins/removeMarketplaceText', 'Remove {0} and the plugins you installed from it? Installed plugins stay until you uninstall them.', marketplace.name),
            nls.localize('qaap/plugins/removeMarketplaceTitle', 'Remove marketplace'),
            nls.localize('qaap/plugins/remove', 'Remove'),
        );
        if (confirmed) {
            await this.runMarketplaceAction(marketplace.name, () => this.client.removeMarketplace(marketplace.name));
        }
    }

    protected renderSection(id: string, title: string, entries: readonly QaapPluginCatalogEntryDTO[]): HTMLElement {
        const section = document.createElement('section');
        section.className = 'qaap-plugins-section';
        section.dataset.sectionId = id;
        const heading = document.createElement('h3');
        heading.className = 'qaap-plugins-section-title';
        heading.textContent = title;
        section.append(heading);

        const expanded = this.state.expanded.has(id);
        const visible = expanded ? entries : entries.slice(0, QAAP_PLUGINS_SECTION_VISIBLE_LIMIT);
        const grid = document.createElement('div');
        grid.className = 'qaap-plugins-grid';
        for (const entry of visible) {
            grid.append(this.renderEntryRow(entry));
        }
        section.append(grid);

        const hidden = entries.length - visible.length;
        if (hidden > 0) {
            section.append(this.textButton(
                nls.localize('qaap/plugins/showMore', 'Show {0} more', String(hidden)),
                () => {
                    this.state.expanded.add(id);
                    this.renderBody();
                },
                'qaap-plugins-show-more',
            ));
        } else if (expanded && entries.length > QAAP_PLUGINS_SECTION_VISIBLE_LIMIT) {
            section.append(this.textButton(nls.localize('qaap/plugins/showLess', 'Show less'), () => {
                this.state.expanded.delete(id);
                this.renderBody();
            }, 'qaap-plugins-show-more'));
        }
        return section;
    }

    protected renderEntryRow(entry: QaapPluginCatalogEntryDTO): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-plugins-row';
        row.dataset.pluginId = entry.id;
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.title = entry.id;
        row.addEventListener('click', event => {
            if (!(event.target as HTMLElement).closest('button, [role="switch"], input')) {
                this.openDetails(entry.id);
            }
        });
        row.addEventListener('keydown', event => {
            if ((event.key === 'Enter' || event.key === ' ') && event.target === row) {
                event.preventDefault();
                this.openDetails(entry.id);
            }
        });
        row.append(this.renderIcon(entry), this.renderEntryText(entry), this.renderEntryAction(entry));
        return row;
    }

    protected renderIcon(entry: { readonly name: string; readonly iconUrl?: string }): HTMLElement {
        return createQaapPluginIcon(entry.iconUrl, 'qaap-plugins-icon');
    }

    protected renderEntryText(entry: QaapPluginCatalogEntryDTO): HTMLElement {
        const text = document.createElement('div');
        text.className = 'qaap-plugins-row-text';
        const name = document.createElement('span');
        name.className = 'qaap-plugins-row-name';
        const bundledTitle = entry.bundled ? this.state.installed.find(plugin => plugin.id === entry.id)?.apps?.[0]?.title : undefined;
        name.textContent = bundledTitle ?? QaapPluginDisplayName.humanize(entry.name);
        name.title = entry.id;
        const description = document.createElement('span');
        description.className = 'qaap-plugins-row-description';
        description.textContent = entry.description;
        description.title = entry.description;
        text.append(name, description);
        return text;
    }

    protected renderEntryAction(entry: QaapPluginCatalogEntryDTO): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-plugins-row-action';
        const busy = this.state.busy.has(entry.id);
        if (entry.installed) {
            const app = this.state.installed.find(plugin => plugin.id === entry.id);
            const open = this.renderOpenApp(app);
            if (open) {
                wrap.append(open);
            }
            wrap.append(
                this.renderToggle(entry.id, entry.installed.enabled, busy),
                this.renderKebab(entry.id, true, undefined, entry.bundled),
            );
            return wrap;
        }
        if (!entry.installable) {
            const unavailable = this.textButton(nls.localize('qaap/plugins/unavailable', 'Unavailable'), () => undefined);
            unavailable.disabled = true;
            unavailable.title = entry.reason === 'unsupported-source'
                ? nls.localize('qaap/plugins/unsupportedSourceReason', 'This plugin comes from a source this build cannot install yet.')
                : nls.localize('qaap/plugins/invalidEntryReason', 'This plugin entry is not valid.');
            wrap.append(unavailable);
            return wrap;
        }
        const install = this.textButton(
            busy ? '' : nls.localize('qaap/plugins/install', 'Install'),
            () => { void this.runPluginAction(entry.id, () => this.client.install(entry.id)); },
            'qaap-plugins-install',
        );
        install.disabled = busy;
        install.setAttribute('aria-label', nls.localize('qaap/plugins/installNamed', 'Install {0}', QaapPluginDisplayName.humanize(entry.name)));
        if (busy) {
            install.append(this.spinner());
        }
        wrap.append(install);
        return wrap;
    }

    protected renderToggle(pluginId: string, enabled: boolean, busy: boolean): HTMLElement {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-plugins-toggle';
        toggle.classList.toggle('qaap-plugins-toggle-on', enabled);
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', String(enabled));
        const label = enabled
            ? nls.localize('qaap/plugins/disable', 'Disable plugin')
            : nls.localize('qaap/plugins/enable', 'Enable plugin');
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        toggle.disabled = busy;
        toggle.addEventListener('click', event => {
            event.stopPropagation();
            void this.runPluginAction(pluginId, () => this.client.setInstalledEnabled(pluginId, !enabled));
        });
        return toggle;
    }

    protected renderKebab(pluginId: string, installed: boolean, detail?: {
        enabled?: boolean; canInstall: boolean; repositoryUrl?: string;
    }, bundled = false): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-plugins-kebab';
        const button = this.iconButton('codicon-kebab-vertical', nls.localize('qaap/plugins/moreActions', 'More actions'), () => {
            menu.hidden = !menu.hidden;
            button.setAttribute('aria-expanded', String(!menu.hidden));
        }, this.state.busy.has(pluginId));
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.addEventListener('click', event => event.stopPropagation());
        const menu = document.createElement('div');
        menu.className = 'qaap-plugins-kebab-menu';
        menu.setAttribute('role', 'menu');
        menu.hidden = true;
        const item = (label: string, action: () => void): HTMLButtonElement => {
            const button = this.textButton(label, () => {
                menu.hidden = true;
                wrap.querySelector('button')?.setAttribute('aria-expanded', 'false');
                action();
            }, 'qaap-plugins-kebab-item');
            button.setAttribute('role', 'menuitem');
            return button;
        };
        if (!detail) {
            menu.append(item(nls.localize('qaap/plugins/details', 'Details'), () => this.openDetails(pluginId)));
        } else if (installed) {
            const enabled = detail.enabled === true;
            menu.append(item(enabled ? nls.localize('qaap/plugins/disable', 'Disable plugin') : nls.localize('qaap/plugins/enable', 'Enable plugin'),
                () => { void this.runPluginAction(pluginId, () => this.client.setInstalledEnabled(pluginId, !enabled)); }));
        } else if (detail.canInstall) {
            menu.append(item(nls.localize('qaap/plugins/install', 'Install'), () => { void this.runPluginAction(pluginId, () => this.client.install(pluginId)); }));
        }
        if (installed && !bundled) {
            menu.append(item(nls.localize('qaap/plugins/update', 'Update'), () => {
                void this.runPluginAction(pluginId, () => this.client.update(pluginId));
            }));
            menu.append(item(nls.localize('qaap/plugins/uninstall', 'Uninstall'), () => { void this.uninstall(pluginId); }));
        }
        if (detail) {
            menu.append(item(nls.localize('qaap/plugins/copyId', 'Copy plugin ID'), () => {
                void navigator.clipboard.writeText(pluginId).catch(() => this.messages.error(nls.localize('qaap/plugins/copyFailed', 'Could not copy the plugin ID.')));
            }));
            const repository = this.externalLink(detail.repositoryUrl, nls.localize('qaap/plugins/openRepository', 'Open repository'));
            if (repository) {
                repository.className = 'qaap-plugins-button qaap-plugins-kebab-item';
                repository.setAttribute('role', 'menuitem');
                menu.append(repository);
            }
        }
        wrap.append(button, menu);
        return wrap;
    }

    protected async uninstall(pluginId: string): Promise<void> {
        const confirmed = await this.confirm(
            nls.localize('qaap/plugins/uninstallText', 'Uninstall {0}? Its skills and commands are removed from the agents.', pluginId.split('@')[0]),
            nls.localize('qaap/plugins/uninstallTitle', 'Uninstall plugin'),
            nls.localize('qaap/plugins/uninstall', 'Uninstall'),
        );
        if (confirmed) {
            await this.runPluginAction(pluginId, () => this.client.uninstall(pluginId));
        }
    }

    protected renderManage(): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-plugins-manage';
        if (this.state.installed.length === 0) {
            wrap.append(this.renderEmpty(nls.localize('qaap/plugins/noInstalled', 'No plugins installed yet.'), false));
            wrap.lastElementChild?.append(this.textButton(nls.localize('qaap/plugins/browsePlugins', 'Browse plugins'), () => this.setView('browse'), 'qaap-plugins-primary'));
            return wrap;
        }
        const list = document.createElement('div');
        list.className = 'qaap-plugins-grid';
        for (const plugin of this.state.installed) {
            const row = document.createElement('div');
            row.className = 'qaap-plugins-row';
            row.dataset.pluginId = plugin.id;
            row.tabIndex = 0;
            row.addEventListener('click', event => {
                if (!(event.target as HTMLElement).closest('button, [role="switch"]')) {
                    this.openDetails(plugin.id);
                }
            });
            const icon = this.renderIcon(plugin);
            const text = this.renderEntryText({
                id: plugin.id,
                name: plugin.name,
                marketplace: plugin.marketplace,
                description: plugin.description ?? '',
                installable: true,
                bundled: plugin.bundled,
                installed: { version: plugin.version, sha: plugin.sha, enabled: plugin.enabled, installedAt: plugin.installedAt },
            });
            const action = document.createElement('div');
            action.className = 'qaap-plugins-row-action';
            const open = this.renderOpenApp(plugin);
            if (open) {
                action.append(open);
            }
            action.append(this.renderToggle(plugin.id, plugin.enabled, this.state.busy.has(plugin.id)), this.renderKebab(plugin.id, true, undefined, plugin.bundled));
            row.append(icon, text, action);
            list.append(row);
        }
        wrap.append(list);
        return wrap;
    }

    protected openDetails(pluginId: string): void {
        if (!this.state.detailId) {
            this.listScrollTop = this.body?.scrollTop ?? this.scrollTop;
        }
        this.state.detailId = pluginId;
        this.scrollTop = 0;
        void this.loadDetails(pluginId);
    }

    protected closeDetails(): void {
        const pluginId = this.state.detailId;
        this.detailsRequest++;
        this.state.detailId = undefined;
        this.scrollTop = this.listScrollTop;
        this.render();
        const row = Array.from(this.body?.querySelectorAll<HTMLElement>('[data-plugin-id]') ?? [])
            .find(item => item.dataset.pluginId === pluginId);
        row?.focus({ preventScroll: true });
    }

    protected async loadDetails(pluginId: string): Promise<void> {
        const request = ++this.detailsRequest;
        this.state.details = undefined;
        this.state.detailsError = undefined;
        this.render();
        try {
            const details = await this.client.details(pluginId);
            if (request === this.detailsRequest) {
                this.state.details = details;
            }
        } catch (error) {
            if (request === this.detailsRequest) {
                this.state.detailsError = QaapUserFacingErrors.toMessage(error,
                    nls.localize('qaap/plugins/detailsFailed', 'The plugin details could not be loaded.'));
            }
        }
        if (request === this.detailsRequest) {
            this.renderBody();
        }
    }

    protected async tryPlugin(pluginId: string, name: string, iconUrl: string | undefined): Promise<void> {
        const state = this.state;
        const host = this.mountedHost;
        if (!host?.tryPlugin || state.busy.has(pluginId)) {
            return;
        }
        state.busy.add(pluginId);
        this.renderBody();
        try {
            let plugin = state.installed.find(item => item.id === pluginId);
            if (!plugin) {
                try {
                    plugin = await this.client.install(pluginId);
                } catch (error) {
                    const installed = (await this.client.listInstalled()).find(item => item.id === pluginId);
                    if (!installed) {
                        throw error;
                    }
                    plugin = installed;
                }
            }
            if (!plugin?.enabled) {
                await this.client.setInstalledEnabled(pluginId, true);
            }
            if (this.page && state === this.state && state.detailId === pluginId) {
                if (host.tryPlugin({ id: pluginId, name, iconUrl: plugin?.iconUrl ?? iconUrl })) {
                    this.hide();
                } else {
                    throw new Error(nls.localize('qaap/plugins/tryNoComposer', 'Open a chat to try this plugin.'));
                }
            }
        } catch (error) {
            void this.messages.error(QaapUserFacingErrors.toMessage(error,
                nls.localize('qaap/plugins/tryFailed', 'The plugin could not be added to the composer.')));
        } finally {
            state.busy.delete(pluginId);
            fireQaapPluginsInstalledChanged();
            if (this.page && state === this.state) {
                await this.reload();
            }
        }
    }

    protected renderOpenApp(plugin: QaapInstalledPluginDTO | undefined): HTMLButtonElement | undefined {
        const host = this.mountedHost;
        const app = plugin?.apps?.[0];
        if (!plugin || !app || plugin.apps?.length !== 1 || !host?.openPluginApp) {
            return undefined;
        }
        const button = this.textButton(nls.localizeByDefault('Open'), () => {
            void host.openPluginApp!(plugin.id, app.id).then(opened => {
                if (!opened) {
                    void this.messages.error(nls.localize('qaap/plugins/openAppFailed', 'The app could not be opened in the views panel.'));
                }
            }).catch(() => this.messages.error(nls.localize('qaap/plugins/openAppFailed', 'The app could not be opened in the views panel.')));
        }, 'qaap-plugins-open-app');
        button.disabled = !plugin.enabled || this.state.busy.has(plugin.id);
        button.setAttribute('aria-label', nls.localize('qaap/plugins/openAppNamed', 'Open {0}', app.title));
        return button;
    }

    protected renderDetails(pluginId: string): HTMLElement {
        const entry = this.state.entries.find(item => item.id === pluginId);
        const installed = this.state.installed.find(item => item.id === pluginId);
        const details = this.state.details;
        const name = (installed?.bundled ? installed.apps?.[0]?.title : undefined)
            ?? QaapPluginDisplayName.humanize(entry?.name ?? installed?.name ?? pluginId.split('@')[0]);
        const marketplace = entry?.marketplace ?? installed?.marketplace ?? pluginId.split('@')[1];
        const iconUrl = installed?.iconUrl ?? entry?.iconUrl;
        const wrap = document.createElement('article');
        wrap.className = 'qaap-plugins-details';
        wrap.setAttribute('aria-labelledby', 'qaap-plugins-detail-title');

        const nav = document.createElement('nav');
        nav.className = 'qaap-plugins-details-nav';
        nav.setAttribute('aria-label', nls.localize('qaap/plugins/navigation', 'Plugin navigation'));
        const crumb = this.textButton(nls.localize('qaap/plugins/title', 'Plugins'), () => this.closeDetails(), 'qaap-plugins-back');
        const current = document.createElement('span');
        current.setAttribute('aria-current', 'page');
        current.textContent = name;
        const divider = document.createElement('span');
        divider.className = 'codicon codicon-chevron-right';
        divider.setAttribute('aria-hidden', 'true');
        const back = this.textButton(nls.localize('qaap/plugins/back', 'Back'), () => this.closeDetails(), 'qaap-plugins-back qaap-plugins-detail-back');
        back.setAttribute('aria-label', nls.localize('qaap/plugins/backToList', 'Back to the list'));
        nav.append(crumb, divider, current, back);

        const heading = document.createElement('header');
        heading.className = 'qaap-plugins-details-heading';
        const title = document.createElement('h2');
        title.id = 'qaap-plugins-detail-title';
        title.textContent = name;
        heading.append(this.renderIcon({ name, iconUrl }), title);

        const actions = document.createElement('div');
        actions.className = 'qaap-plugins-details-actions';
        const busy = this.state.busy.has(pluginId);
        const canInstall = Boolean(entry?.installable);
        const repo = details?.source?.repo;
        const repositoryUrl = repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}` : undefined;
        if (entry || installed) {
            actions.append(this.renderKebab(pluginId, Boolean(installed), {
                enabled: installed?.enabled, canInstall, repositoryUrl,
            }, installed?.bundled ?? entry?.bundled));
        }
        const open = this.renderOpenApp(installed);
        if (open) {
            open.classList.add('qaap-plugins-primary');
            actions.append(open);
        }
        if (!installed?.bundled && this.mountedHost?.tryPlugin && (installed || canInstall)) {
            const tryButton = this.textButton(nls.localize('qaap/plugins/tryNow', 'Try now'), () => {
                void this.tryPlugin(pluginId, name, iconUrl);
            }, 'qaap-plugins-primary qaap-plugins-try');
            tryButton.disabled = busy;
            const glyph = this.spinner();
            if (!busy) {
                glyph.className = 'codicon codicon-comment-discussion';
            }
            tryButton.prepend(glyph);
            actions.append(tryButton);
        }
        heading.append(actions);
        const description = details?.manifest.description ?? installed?.description ?? entry?.description;
        wrap.append(nav, heading);
        if (description) {
            const text = document.createElement('p');
            text.className = 'qaap-plugins-details-description';
            text.textContent = description;
            wrap.append(text);
        }
        if (this.state.detailsError) {
            const error = this.renderEmpty(this.state.detailsError, false);
            error.setAttribute('role', 'alert');
            error.append(this.textButton(nls.localize('qaap/plugins/retry', 'Try again'), () => { void this.loadDetails(pluginId); }));
            wrap.append(error);
        } else if (!details) {
            wrap.append(this.renderSkeleton());
        }
        if (details) {
            const mcpPending = nls.localize('qaap/plugins/mcpPending', 'Plugin MCP servers are not active yet.');
            if (details.mcpServers.length > 0) {
                wrap.append(this.renderComponentList(nls.localize('qaap/plugins/mcpServers', 'MCP servers'),
                    details.mcpServers.map(server => ({ name: server })), 'codicon-server', mcpPending));
            } else if (details.unsupportedComponents.some(component => component === '.mcp.json' || component === 'mcpServers')) {
                wrap.append(this.renderComponentList(nls.localize('qaap/plugins/mcpServers', 'MCP servers'), [], 'codicon-server', mcpPending, false));
            }
            if (details.skills.length) {
                wrap.append(this.renderComponentList(nls.localize('qaap/plugins/skills', 'Skills'), details.skills, 'codicon-sparkle'));
            }
            if (details.commands.length) {
                const commands = details.commands.map(command => ({ ...command, name: `/${command.name}` }));
                wrap.append(this.renderComponentList(nls.localize('qaap/plugins/commands', 'Commands'), commands, 'codicon-terminal'));
            }
            const unsupported = nls.localize('qaap/plugins/notSupported', 'Not supported yet');
            if (details.agents || details.unsupportedComponents.includes('agents')) {
                wrap.append(this.renderComponentList(nls.localize('qaap/plugins/agents', 'Agents'), [], 'codicon-robot',
                    unsupported, details.agents || false));
            }
            if (details.hooks) {
                wrap.append(this.renderComponentList(nls.localize('qaap/plugins/hooks', 'Hooks'), [], 'codicon-plug', unsupported, 1));
            }
        }

        const information = document.createElement('section');
        information.className = 'qaap-plugins-detail-section';
        const infoTitle = document.createElement('h3');
        infoTitle.textContent = nls.localize('qaap/plugins/information', 'Information');
        const version = details?.manifest.version ?? installed?.version ?? entry?.version;
        const sha = details?.sha ?? installed?.sha ?? entry?.installed?.sha;
        const website = details?.manifest.homepage ?? entry?.homepage;
        information.append(infoTitle, this.renderFacts([
            [nls.localize('qaap/plugins/developer', 'Developer'), details?.manifest.author ?? entry?.author],
            [nls.localize('qaap/plugins/category', 'Category'), entry?.category],
            [nls.localize('qaap/plugins/factVersion', 'Version'), version && version !== 'unversioned' ? version : shortSha(sha)],
            [nls.localize('qaap/plugins/website', 'Website'), this.externalLink(website, website)],
            [nls.localize('qaap/plugins/factLicense', 'License'), details?.license ?? installed?.license ?? entry?.license],
            [nls.localize('qaap/plugins/marketplace', 'Marketplace'), marketplace],
        ]));
        wrap.append(information);

        const advanced = document.createElement('details');
        advanced.className = 'qaap-plugins-detail-section qaap-plugins-advanced';
        const summary = document.createElement('summary');
        summary.textContent = nls.localize('qaap/plugins/advanced', 'Advanced details');
        const commitUrl = repo ? githubCommitUrl(repo, sha) : undefined;
        advanced.append(summary, this.renderFacts([
            [nls.localize('qaap/plugins/pluginId', 'Plugin ID'), pluginId],
            [nls.localize('qaap/plugins/source', 'Source'), repo ? `${repo}${details?.source?.path ? `/${details.source.path}` : ''}` : undefined],
            [nls.localize('qaap/plugins/factCommit', 'Commit'), this.externalLink(commitUrl, shortSha(sha)) ?? shortSha(sha)],
            [nls.localize('qaap/plugins/installedDate', 'Installed'), installed ? new Date(installed.installedAt).toLocaleDateString() : undefined],
            [nls.localize('qaap/plugins/staged', 'Components available to agents'), installed
                ? [...installed.components.skills, ...installed.components.commands.map(command => `/${command}`)].join(', ') : undefined],
        ]));
        wrap.append(advanced);
        return wrap;
    }

    protected renderFacts(items: ReadonlyArray<readonly [string, string | HTMLElement | undefined]>): HTMLElement {
        const facts = document.createElement('dl');
        facts.className = 'qaap-plugins-facts';
        for (const [label, value] of items) {
            if (value) {
                const dt = document.createElement('dt');
                dt.textContent = label;
                const dd = document.createElement('dd');
                dd.append(value);
                facts.append(dt, dd);
            }
        }
        return facts;
    }

    protected externalLink(url: string | undefined, label: string | undefined): HTMLAnchorElement | undefined {
        if (!url || !label || !/^https:\/\//i.test(url)) {
            return undefined;
        }
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = label;
        const glyph = document.createElement('span');
        glyph.className = 'codicon codicon-link-external';
        glyph.setAttribute('aria-hidden', 'true');
        link.append(' ', glyph);
        return link;
    }

    protected renderComponentList(title: string, items: readonly QaapPluginComponentDetails[], icon: string, note?: string,
        count: number | false = items.length): HTMLElement {
        const block = document.createElement('section');
        block.className = 'qaap-plugins-detail-section';
        const heading = document.createElement('h3');
        heading.textContent = count === false ? title : nls.localize('qaap/plugins/componentCount', '{0} ({1})', title, count);
        block.append(heading);
        if (note) {
            const hint = document.createElement('p');
            hint.className = 'qaap-plugins-details-meta';
            hint.textContent = note;
            block.append(hint);
        }
        if (items.length) {
            const list = document.createElement('ul');
            list.className = 'qaap-plugins-component-list';
            for (const item of items) {
                const row = document.createElement('li');
                const tile = document.createElement('span');
                tile.className = `qaap-plugins-component-icon codicon ${icon}`;
                tile.setAttribute('aria-hidden', 'true');
                const copy = document.createElement('div');
                const name = document.createElement('strong');
                name.textContent = item.name;
                copy.append(name);
                if (item.description) {
                    const description = document.createElement('p');
                    description.textContent = item.description;
                    copy.append(description);
                }
                row.append(tile, copy);
                list.append(row);
            }
            block.append(list);
        }
        return block;
    }

    protected isMarketplaceEnabled(name: string): boolean {
        return this.state.marketplaces.find(item => item.name === name)?.enabled === true;
    }

    // ----- Small DOM helpers ----------------------------------------------------------------------------------------

    protected textButton(label: string, onClick: () => void, className = ''): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `qaap-plugins-button ${className}`.trim();
        button.textContent = label;
        button.addEventListener('click', event => {
            event.stopPropagation();
            onClick();
        });
        return button;
    }

    protected iconButton(icon: string, label: string, onClick: () => void, disabled: boolean): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-plugins-icon-button';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.disabled = disabled;
        const glyph = document.createElement('span');
        glyph.className = `codicon ${icon}`;
        glyph.setAttribute('aria-hidden', 'true');
        button.append(glyph);
        button.addEventListener('click', event => {
            event.stopPropagation();
            onClick();
        });
        return button;
    }

    protected spinner(): HTMLElement {
        const glyph = document.createElement('span');
        glyph.className = 'codicon codicon-loading codicon-modifier-spin qaap-plugins-spinner';
        glyph.setAttribute('aria-hidden', 'true');
        return glyph;
    }
}
