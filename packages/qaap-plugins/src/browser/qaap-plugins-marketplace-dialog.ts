// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import type {
    QaapInstalledPluginDTO,
    QaapPluginCatalogEntryDTO,
    QaapPluginCatalogTab,
    QaapPluginMarketplaceDTO,
} from '../common/qaap-plugin-types';
import { QaapPluginDisplayName } from '../common/qaap-plugin-display-name';
import { QaapPluginsClient } from './qaap-plugins-client';
import {
    QAAP_PLUGINS_SECTION_VISIBLE_LIMIT,
    filterCatalogEntries,
    githubCommitUrl,
    groupCatalogEntriesBySection,
    monogramLetter,
    shortSha,
} from './qaap-plugins-catalog-view';

export type QaapPluginsDialogView = 'browse' | 'manage';

/** The community catalog's marketplace name, which the Community tab turns on. */
const COMMUNITY_MARKETPLACE = 'claude-plugins-community';
const SEARCH_DEBOUNCE_MS = 150;
const TABS: ReadonlyArray<QaapPluginCatalogTab> = ['public', 'community', 'personal'];

interface QaapPluginsDialogState {
    view: QaapPluginsDialogView;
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
}

/**
 * The plugin marketplace dialog (ZCode-style): Public / Community / Personal catalogs, install, enable, update and
 * uninstall, and the Manage view. Plain DOM like the rest of the Work Hub dialogs. One instance per page; the
 * `qaap.plugins.openMarketplace` command opens it. Every mutation reloads the lists from the backend.
 */
@injectable()
export class QaapPluginsMarketplaceDialog {

    @inject(QaapPluginsClient)
    protected readonly client: QaapPluginsClient;

    @inject(MessageService)
    protected readonly messages: MessageService;

    protected overlay: HTMLElement | undefined;
    protected dialogElement: HTMLElement | undefined;
    protected headerTitle: HTMLElement | undefined;
    protected toolbar: HTMLElement | undefined;
    protected tabList: HTMLElement | undefined;
    protected searchInput: HTMLInputElement | undefined;
    protected body: HTMLElement | undefined;
    protected header: HTMLElement | undefined;
    protected returnFocus: HTMLElement | undefined;
    protected searchTimer: ReturnType<typeof setTimeout> | undefined;
    protected scrollTop = 0;
    protected readonly onKeydown = (event: KeyboardEvent): void => this.handleKeydown(event);

    protected state: QaapPluginsDialogState = QaapPluginsMarketplaceDialog.initialState('browse');

    static initialState(view: QaapPluginsDialogView): QaapPluginsDialogState {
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

    /** `true` while the dialog is on screen. */
    isOpen(): boolean {
        return this.overlay !== undefined;
    }

    /** Opens the dialog on `view`, or switches an open one. */
    open(view: QaapPluginsDialogView = 'browse'): void {
        if (this.overlay) {
            this.setView(view);
            return;
        }
        this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        this.state = QaapPluginsMarketplaceDialog.initialState(view);
        this.build();
        document.body.append(this.overlay!);
        document.addEventListener('keydown', this.onKeydown, true);
        this.render();
        this.searchInput?.focus();
        void this.reload();
    }

    /** Closes the dialog and gives focus back to the element that opened it. */
    close(): void {
        if (!this.overlay) {
            return;
        }
        document.removeEventListener('keydown', this.onKeydown, true);
        if (this.searchTimer !== undefined) {
            clearTimeout(this.searchTimer);
            this.searchTimer = undefined;
        }
        this.overlay.remove();
        this.overlay = undefined;
        this.dialogElement = undefined;
        this.headerTitle = undefined;
        this.tabList = undefined;
        this.searchInput = undefined;
        this.body = undefined;
        this.header = undefined;
        const toFocus = this.returnFocus;
        this.returnFocus = undefined;
        toFocus?.focus?.();
    }

    /** Switches between the browse and manage views of the open dialog. */
    setView(view: QaapPluginsDialogView): void {
        this.state.view = view;
        this.state.detailId = undefined;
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
        this.state.loading = true;
        this.state.loadError = undefined;
        this.render();
        try {
            const [marketplaces, entries, installed] = await Promise.all([
                this.client.listMarketplaces(),
                this.client.catalog(),
                this.client.listInstalled(),
            ]);
            this.state.marketplaces = marketplaces;
            this.state.entries = entries;
            this.state.installed = installed;
        } catch (error) {
            this.state.loadError = QaapUserFacingErrors.toMessage(error, nls.localize('qaap/plugins/loadFailed', 'The plugins could not be loaded.'));
        } finally {
            this.state.loading = false;
            this.render();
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
        this.state.busy.add(pluginId);
        this.render();
        try {
            await action();
        } catch (error) {
            void this.messages.error(QaapUserFacingErrors.toMessage(error, nls.localize('qaap/plugins/actionFailed', 'The plugin action failed.')));
        } finally {
            this.state.busy.delete(pluginId);
            await this.reload();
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
        const overlay = document.createElement('div');
        overlay.className = 'qaap-plugins-overlay';
        overlay.addEventListener('mousedown', event => {
            if (event.target === overlay) {
                this.close();
            }
        });

        const dialog = document.createElement('div');
        dialog.className = 'qaap-plugins-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'qaap-plugins-dialog-title');

        this.header = document.createElement('div');
        this.header.className = 'qaap-plugins-header';

        this.headerTitle = document.createElement('h2');
        this.headerTitle.id = 'qaap-plugins-dialog-title';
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

        dialog.append(this.header, this.toolbar, this.body);
        overlay.append(dialog);
        this.overlay = overlay;
        this.dialogElement = dialog;
    }

    protected render(): void {
        if (!this.overlay) {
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

        const close = this.iconButton('codicon-close', nls.localize('qaap/plugins/close', 'Close'), () => this.close(), false);

        this.header.replaceChildren(this.headerTitle!, refresh, addWrap, primary, close);

        this.dialogElement?.querySelector('.qaap-plugins-add-form')?.remove();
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
        if (this.state.tab === 'community' && !this.isMarketplaceEnabled(COMMUNITY_MARKETPLACE)) {
            return [this.renderCommunityOff()];
        }
        const nodes: HTMLElement[] = [];
        if (this.state.tab === 'personal') {
            nodes.push(this.renderPersonalChips());
        }
        const tabMarketplaces = new Set(this.state.marketplaces.filter(item => item.tab === this.state.tab).map(item => item.name));
        const inTab = this.state.entries.filter(entry => tabMarketplaces.has(entry.marketplace));
        const matches = filterCatalogEntries(inTab, this.state.query);
        if (matches.length === 0) {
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
        for (const section of groupCatalogEntriesBySection(matches)) {
            nodes.push(this.renderSection(section.id, section.title, section.entries));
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
        const monogram = document.createElement('span');
        monogram.className = 'qaap-plugins-icon qaap-plugins-monogram';
        monogram.textContent = monogramLetter(QaapPluginDisplayName.humanize(entry.name));
        monogram.classList.add(`qaap-plugins-monogram-${QaapPluginDisplayName.monogramTone(entry.name)}`);
        monogram.setAttribute('aria-hidden', 'true');
        if (!entry.iconUrl || !/^https:\/\//i.test(entry.iconUrl)) {
            return monogram;
        }
        const image = document.createElement('img');
        image.className = 'qaap-plugins-icon';
        image.loading = 'lazy';
        image.alt = '';
        image.src = entry.iconUrl;
        image.addEventListener('error', () => image.replaceWith(monogram));
        return image;
    }

    protected renderEntryText(entry: QaapPluginCatalogEntryDTO): HTMLElement {
        const text = document.createElement('div');
        text.className = 'qaap-plugins-row-text';
        const name = document.createElement('span');
        name.className = 'qaap-plugins-row-name';
        name.textContent = QaapPluginDisplayName.humanize(entry.name);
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
            wrap.append(
                this.renderToggle(entry.id, entry.installed.enabled, busy),
                this.renderKebab(entry.id, true),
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

    protected renderKebab(pluginId: string, installed: boolean): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-plugins-kebab';
        const button = this.iconButton('codicon-kebab-vertical', nls.localize('qaap/plugins/moreActions', 'More actions'), () => {
            menu.hidden = !menu.hidden;
            button.setAttribute('aria-expanded', String(!menu.hidden));
        }, false);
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
                action();
            }, 'qaap-plugins-kebab-item');
            button.setAttribute('role', 'menuitem');
            return button;
        };
        menu.append(item(nls.localize('qaap/plugins/details', 'Details'), () => this.openDetails(pluginId)));
        if (installed) {
            menu.append(item(nls.localize('qaap/plugins/update', 'Update'), () => {
                void this.runPluginAction(pluginId, () => this.client.update(pluginId));
            }));
            menu.append(item(nls.localize('qaap/plugins/uninstall', 'Uninstall'), () => { void this.uninstall(pluginId); }));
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
            const icon = this.renderIcon({ name: plugin.name });
            const text = this.renderEntryText({
                id: plugin.id,
                name: plugin.name,
                marketplace: plugin.marketplace,
                description: plugin.description ?? '',
                installable: true,
                installed: { version: plugin.version, sha: plugin.sha, enabled: plugin.enabled, installedAt: plugin.installedAt },
            });
            const action = document.createElement('div');
            action.className = 'qaap-plugins-row-action';
            action.append(this.renderToggle(plugin.id, plugin.enabled, this.state.busy.has(plugin.id)), this.renderKebab(plugin.id, true));
            row.append(icon, text, action);
            list.append(row);
        }
        wrap.append(list);
        return wrap;
    }

    protected openDetails(pluginId: string): void {
        this.state.detailId = pluginId;
        this.scrollTop = 0;
        this.render();
    }

    protected renderDetails(pluginId: string): HTMLElement {
        const entry = this.state.entries.find(item => item.id === pluginId);
        const installed = this.state.installed.find(item => item.id === pluginId);
        const wrap = document.createElement('div');
        wrap.className = 'qaap-plugins-details';

        const back = this.textButton(nls.localize('qaap/plugins/back', 'Back'), () => {
            this.state.detailId = undefined;
            this.render();
        }, 'qaap-plugins-back');
        back.setAttribute('aria-label', nls.localize('qaap/plugins/backToList', 'Back to the list'));
        wrap.append(back);

        if (!entry && !installed) {
            wrap.append(this.renderEmpty(nls.localize('qaap/plugins/detailsMissing', 'This plugin is no longer in the catalog.'), false));
            return wrap;
        }

        const name = entry?.name ?? installed!.name;
        const marketplace = entry?.marketplace ?? installed!.marketplace;
        const source = this.state.marketplaces.find(item => item.name === marketplace)?.source ?? marketplace;
        const version = entry?.version ?? installed?.version;
        const sha = entry?.installed?.sha ?? installed?.sha;
        const description = entry?.description ?? installed?.description ?? '';

        const heading = document.createElement('div');
        heading.className = 'qaap-plugins-details-heading';
        heading.append(this.renderIcon({ name, iconUrl: entry?.iconUrl }));
        const titleBox = document.createElement('div');
        const title = document.createElement('h3');
        title.textContent = QaapPluginDisplayName.humanize(name);
        title.title = pluginId;
        const from = document.createElement('div');
        from.className = 'qaap-plugins-details-meta';
        from.textContent = nls.localize('qaap/plugins/detailsFrom', 'From {0}', marketplace);
        titleBox.append(title, from);
        heading.append(titleBox);
        wrap.append(heading);

        const facts = document.createElement('dl');
        facts.className = 'qaap-plugins-facts';
        const addFact = (label: string, value: string | HTMLElement | undefined): void => {
            if (value === undefined || value === '') {
                return;
            }
            const dt = document.createElement('dt');
            dt.textContent = label;
            const dd = document.createElement('dd');
            if (typeof value === 'string') {
                dd.textContent = value;
            } else {
                dd.append(value);
            }
            facts.append(dt, dd);
        };
        addFact(nls.localize('qaap/plugins/factVersion', 'Version'), version);
        const short = shortSha(sha);
        const commit = githubCommitUrl(source, sha);
        if (short) {
            if (commit) {
                const link = document.createElement('a');
                link.href = commit;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.textContent = short;
                addFact(nls.localize('qaap/plugins/factCommit', 'Commit'), link);
            } else {
                addFact(nls.localize('qaap/plugins/factCommit', 'Commit'), short);
            }
        }
        addFact(nls.localize('qaap/plugins/factAuthor', 'Author'), entry?.author);
        addFact(nls.localize('qaap/plugins/factLicense', 'License'), entry?.license ?? installed?.license);
        if (entry?.homepage && /^https:\/\//i.test(entry.homepage)) {
            const link = document.createElement('a');
            link.href = entry.homepage;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = entry.homepage;
            addFact(nls.localize('qaap/plugins/factHomepage', 'Homepage'), link);
        }
        wrap.append(facts);

        if (description) {
            const text = document.createElement('p');
            text.className = 'qaap-plugins-details-description';
            text.textContent = description;
            wrap.append(text);
        }

        if (installed) {
            wrap.append(this.renderComponentList(nls.localize('qaap/plugins/skills', 'Skills'), installed.components.skills));
            wrap.append(this.renderComponentList(nls.localize('qaap/plugins/commands', 'Commands'), installed.components.commands.map(command => `/${command}`)));
            if (installed.unsupportedComponents.length > 0) {
                const note = document.createElement('div');
                note.className = 'qaap-plugins-unsupported';
                const heading2 = document.createElement('h4');
                heading2.textContent = nls.localize('qaap/plugins/notSupported', 'Not supported yet');
                const hint = document.createElement('p');
                hint.textContent = nls.localize('qaap/plugins/notSupportedNote', 'MCP servers, hooks, agents and panels from plugins are coming soon.');
                const list = document.createElement('ul');
                for (const item of installed.unsupportedComponents) {
                    const li = document.createElement('li');
                    li.textContent = item;
                    list.append(li);
                }
                note.append(heading2, hint, list);
                wrap.append(note);
            }
        }

        const actions = document.createElement('div');
        actions.className = 'qaap-plugins-details-actions';
        if (installed) {
            actions.append(
                this.renderToggle(pluginId, installed.enabled, this.state.busy.has(pluginId)),
                this.textButton(nls.localize('qaap/plugins/update', 'Update'), () => { void this.runPluginAction(pluginId, () => this.client.update(pluginId)); }),
                this.textButton(nls.localize('qaap/plugins/uninstall', 'Uninstall'), () => { void this.uninstall(pluginId); }),
            );
        } else if (entry?.installable) {
            actions.append(this.textButton(nls.localize('qaap/plugins/install', 'Install'), () => {
                void this.runPluginAction(pluginId, () => this.client.install(pluginId));
            }, 'qaap-plugins-primary'));
        }
        wrap.append(actions);
        return wrap;
    }

    protected renderComponentList(title: string, items: readonly string[]): HTMLElement {
        const block = document.createElement('div');
        block.className = 'qaap-plugins-components';
        const heading = document.createElement('h4');
        heading.textContent = title;
        block.append(heading);
        if (items.length === 0) {
            const none = document.createElement('p');
            none.textContent = nls.localize('qaap/plugins/componentsNone', 'None');
            block.append(none);
            return block;
        }
        const list = document.createElement('ul');
        for (const item of items) {
            const li = document.createElement('li');
            li.textContent = item;
            list.append(li);
        }
        block.append(list);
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

    /** Escape closes; Tab stays inside the dialog (focus trap). */
    protected handleKeydown(event: KeyboardEvent): void {
        if (!this.overlay) {
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
            return;
        }
        if (event.key !== 'Tab' || !this.dialogElement) {
            return;
        }
        const focusable = Array.from(this.dialogElement.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        )).filter(element => !element.hidden && element.offsetParent !== null);
        if (focusable.length === 0) {
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !this.dialogElement.contains(active))) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (active === last || !this.dialogElement.contains(active))) {
            event.preventDefault();
            first.focus();
        }
    }
}
