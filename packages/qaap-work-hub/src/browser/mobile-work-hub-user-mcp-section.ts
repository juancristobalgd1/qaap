// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapUserMcpConnectFlow, QaapUserMcpConnectOutcome } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-connect-flow';
import type { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';
import type { QaapTenantEgressClient } from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import {
    QaapUserMcpAttachMode,
    QaapUserMcpPolicy,
    QaapUserMcpProbeResult,
    QaapUserMcpServerView,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpPresentation, QaapUserMcpRowAction, QaapUserMcpView } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-view';
import { QaapRecommendedMcp, QaapRecommendedMcpEntry } from '@theia/qaap-composer/lib/common/qaap-recommended-mcp-catalog';
import { createQaapMcpMark, resolveQaapMcpIconId } from '@theia/qaap-composer/lib/browser/qaap-recommended-mcp-logos';
import { UserMcpMenuPanel } from './mobile-work-hub-user-mcp-menu-panel';

export interface MobileWorkHubUserMcpSectionOptions {
    readonly service: Pick<QaapUserMcpService, 'getViews' | 'ensureReady' | 'refresh' | 'retainLive' | 'onDidChange' | 'hasLoadFailed' | 'isLoaded' | 'supportsLocalServers'> & {
        readonly client: Pick<QaapUserMcpService['client'], 'create' | 'update' | 'remove' | 'disconnect' | 'probe'>;
    };
    readonly connectFlow: Pick<QaapUserMcpConnectFlow, 'start'>;
    readonly egress: Pick<QaapTenantEgressClient, 'add'>;
    /** Servers configured locally (the `ai-features.mcp.mcpServers` preference), so "Recommended" can mark them installed too. */
    readonly localServers?: () => ReadonlyArray<{ readonly name?: string; readonly url?: string; readonly label?: string; readonly plugin?: boolean }>;
    /** Fires when the local servers change, so the Installed list follows without a reload. */
    readonly onDidChangeLocalServers?: (listener: () => void) => Disposable;
    /** Removes one local server by name (deletes it from `ai-features.mcp.mcpServers`); without it a local server can only be managed, not uninstalled, from Recommended. */
    readonly removeLocalServer?: (name: string) => Promise<void>;
}

/** The two tabs of Settings → MCP. */
export type MobileWorkHubUserMcpTab = 'installed' | 'recommended';

/** Why the Add form refused or could not finish; shown under the form as plain text. */
type AddProblem = string;

/** What a row is asking the user about before it acts. */
type RowPrompt =
    | { readonly kind: 'allow-host'; readonly host: string; readonly advertised: boolean }
    | { readonly kind: 'remove' }
    | { readonly kind: 'sign-out' };

const MAX_NAME_LENGTH = 100;

/** A server configured locally (`ai-features.mcp.mcpServers`), as the Installed list shows it. */
interface LocalServer {
    readonly name: string;
    readonly url?: string;
    readonly label?: string;
    readonly plugin?: boolean;
}

/** The server behind an Installed card, with the name and host its menu shows. */
type InstalledTarget =
    | { readonly kind: 'remote'; readonly name: string; readonly host: string; readonly view: QaapUserMcpServerView }
    | { readonly kind: 'local'; readonly name: string; readonly host: string; readonly server: LocalServer };

/**
 * Settings → MCP: the user's remote MCP servers, backed by the gateway.
 *
 * One row per server with its status (Connected, Needs sign-in, Error, Egress blocked, Needs attention), the
 * buttons that make sense for that state (Connect, Disconnect, Sign out, Remove, Allow host) and the tool policy
 * (ask every time / allow read-only tools). "Add server" validates the https URL, asks the BACKEND to call it once
 * (a 401 means it signs in with OAuth), offers to allow the host when the workspace's egress proxy refuses it,
 * and creates the entry. Secrets never come back from the gateway, so nothing here can show one.
 *
 * Connect reserves its window synchronously inside the click handler (`QaapUserMcpConnectFlow`), which is what
 * iOS Safari needs to let the sign-in page open.
 *
 * Every text that originates in a server (its name, error details) is inserted with `textContent`.
 */
export class MobileWorkHubUserMcpSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly list: HTMLElement;
    protected readonly tabButtons = new Map<MobileWorkHubUserMcpTab, HTMLButtonElement>();
    protected readonly installedPane: HTMLElement;
    protected readonly recommendedPane: HTMLElement;
    protected readonly recommendedGrid: HTMLElement;
    protected readonly searchInput: HTMLInputElement;
    protected readonly formHint: HTMLElement;
    protected readonly regionField: HTMLElement;
    protected readonly regionSelect: HTMLSelectElement;
    protected readonly advanced: HTMLDetailsElement;
    protected activeTab: MobileWorkHubUserMcpTab = 'installed';
    /** The header name a recommended entry offered; left empty (with no value) it is ignored instead of refused. */
    protected prefilledHeaderName: string | undefined;
    protected prefilledEntry: QaapRecommendedMcpEntry | undefined;
    protected readonly form: HTMLFormElement;
    protected readonly formStatus: HTMLElement;
    protected readonly nameInput: HTMLInputElement;
    protected readonly urlInput: HTMLInputElement;
    protected readonly headerNameInput: HTMLInputElement;
    protected readonly headerValueInput: HTMLInputElement;
    protected readonly addButton: HTMLButtonElement;
    protected readonly submitButton: HTMLButtonElement;
    protected readonly toDispose: Disposable[] = [];
    /** A prompt open on a row, by server id. */
    protected readonly prompts = new Map<string, RowPrompt>();
    /** A line of feedback under a row (the sign-in link a blocked window needs, a failed action), by server id. */
    protected readonly notices = new Map<string, { readonly text: string; readonly href?: string; readonly signIn?: boolean }>();
    protected readonly busy = new Set<string>();
    protected pendingAllow: { readonly host: string } | undefined;
    protected adding = false;
    /** Screen-reader announcements ("Linear uninstalled."), outside the tabs so a re-render never swallows them. */
    protected readonly liveRegion: HTMLElement;
    /** A failed uninstall, by catalog entry id, shown under its card. */
    protected readonly recommendedProblems = new Map<string, string>();
    /** The control to focus once the Recommended cards are rebuilt, so a re-render never drops keyboard focus. */
    protected pendingRecommendedFocus: { readonly entryId: string; readonly action: string } | undefined;
    /** The recommended card whose menu (Manage / Uninstall) is open. */
    protected openMenuEntryId: string | undefined;
    /** The server row highlighted after "Manage" or a duplicate add. */
    protected highlightedServerId: string | undefined;
    /** The "⋯" menu of an Installed card. It is keyed by its server, and survives a re-render of the list. */
    protected readonly menu: UserMcpMenuPanel;
    /** The control to focus once the Installed cards are rebuilt (the confirm of a question, or the card's "⋯"). */
    protected pendingInstalledFocus: { readonly key: string; readonly selector: string } | undefined;

    constructor(protected readonly options: MobileWorkHubUserMcpSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-user-mcp';

        const header = document.createElement('div');
        header.className = 'qaap-user-mcp-header';
        const title = document.createElement('h3');
        title.className = 'qaap-user-mcp-title';
        title.textContent = nls.localize('qaap/userMcp/title/mcp', 'MCP');
        this.addButton = document.createElement('button');
        this.addButton.type = 'button';
        this.addButton.className = 'theia-button qaap-user-mcp-add qaap-user-mcp-light-button';
        const addIcon = document.createElement('span');
        addIcon.className = 'codicon codicon-add';
        addIcon.setAttribute('aria-hidden', 'true');
        this.addButton.append(addIcon, nls.localize('qaap/userMcp/addMcpServer', 'Add MCP server'));
        this.addButton.addEventListener('click', () => this.toggleForm(!!this.form.hidden));
        header.append(title, this.addButton);

        const tabs = this.createTabs();

        this.list = document.createElement('div');
        this.list.className = 'qaap-user-mcp-list qaap-user-mcp-installed-grid';
        this.installedPane = this.createPane('installed');
        this.installedPane.append(this.list);

        this.searchInput = document.createElement('input');
        this.searchInput.type = 'search';
        this.searchInput.className = 'theia-input qaap-user-mcp-reco-search-input';
        this.searchInput.autocomplete = 'off';
        const searchLabel = nls.localize('qaap/userMcp/recommended/search', 'Search recommended MCPs');
        this.searchInput.placeholder = searchLabel;
        this.searchInput.setAttribute('aria-label', searchLabel);
        this.searchInput.addEventListener('input', () => {
            this.openMenuEntryId = undefined;
            this.renderRecommended();
        });
        const search = document.createElement('div');
        search.className = 'qaap-user-mcp-reco-search';
        const searchIcon = document.createElement('span');
        searchIcon.className = 'codicon codicon-search qaap-user-mcp-reco-search-icon';
        searchIcon.setAttribute('aria-hidden', 'true');
        search.append(searchIcon, this.searchInput);
        this.recommendedGrid = document.createElement('div');
        this.recommendedGrid.className = 'qaap-user-mcp-reco-grid';
        this.recommendedPane = this.createPane('recommended');
        this.recommendedPane.hidden = true;
        this.recommendedPane.append(search, this.recommendedGrid);

        this.form = document.createElement('form');
        this.form.className = 'qaap-user-mcp-form';
        this.form.hidden = true;
        this.form.noValidate = true;
        this.nameInput = this.createInput('text', nls.localize('qaap/userMcp/form/name', 'Name'), 'qaap-user-mcp-name-input');
        this.nameInput.maxLength = MAX_NAME_LENGTH;
        this.nameInput.autocomplete = 'off';
        this.urlInput = this.createInput('url', nls.localize('qaap/userMcp/form/url', 'Server URL'), 'qaap-user-mcp-url-input');
        this.urlInput.placeholder = 'https://mcp.example.com/mcp';
        this.urlInput.autocomplete = 'off';
        this.urlInput.inputMode = 'url';
        const advanced = document.createElement('details');
        this.advanced = advanced;
        advanced.className = 'qaap-user-mcp-advanced';
        const summary = document.createElement('summary');
        summary.textContent = nls.localize('qaap/userMcp/form/advanced', 'API key instead of sign-in');
        this.headerNameInput = this.createInput('text', nls.localize('qaap/userMcp/form/headerName', 'Header name'), 'qaap-user-mcp-header-name-input');
        this.headerNameInput.placeholder = 'Authorization';
        this.headerNameInput.autocomplete = 'off';
        this.headerValueInput = this.createInput('password', nls.localize('qaap/userMcp/form/headerValue', 'Header value'), 'qaap-user-mcp-header-value-input');
        this.headerValueInput.placeholder = 'Bearer …';
        this.headerValueInput.autocomplete = 'off';
        advanced.append(summary, this.fieldOf(this.headerNameInput), this.fieldOf(this.headerValueInput));
        this.formStatus = document.createElement('div');
        this.formStatus.className = 'qaap-user-mcp-form-status';
        this.formStatus.setAttribute('role', 'status');
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-form-actions';
        this.submitButton = document.createElement('button');
        this.submitButton.type = 'submit';
        this.submitButton.className = 'theia-button main';
        this.submitButton.textContent = nls.localize('qaap/userMcp/form/add', 'Add');
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-button secondary';
        cancel.textContent = nls.localizeByDefault('Cancel');
        cancel.addEventListener('click', () => this.toggleForm(false));
        actions.append(this.submitButton, cancel);
        this.formHint = document.createElement('p');
        this.formHint.className = 'qaap-user-mcp-form-hint';
        this.formHint.hidden = true;
        this.regionSelect = document.createElement('select');
        this.regionSelect.className = 'theia-select qaap-user-mcp-region-select';
        this.regionSelect.setAttribute('aria-label', nls.localize('qaap/userMcp/form/region', 'Region'));
        this.regionSelect.addEventListener('change', () => {
            if (this.prefilledEntry) {
                this.urlInput.value = QaapRecommendedMcp.urlFor(this.prefilledEntry, this.regionSelect.value);
            }
        });
        this.regionField = document.createElement('label');
        this.regionField.className = 'qaap-user-mcp-field qaap-user-mcp-region';
        this.regionField.hidden = true;
        const regionLabel = document.createElement('span');
        regionLabel.className = 'qaap-user-mcp-field-label';
        regionLabel.textContent = nls.localize('qaap/userMcp/form/region', 'Region');
        this.regionField.append(regionLabel, this.regionSelect);
        this.form.append(this.formHint, this.fieldOf(this.nameInput), this.regionField, this.fieldOf(this.urlInput), advanced, this.formStatus, actions);
        this.form.addEventListener('submit', ev => {
            ev.preventDefault();
            void this.submitAdd();
        });

        this.liveRegion = document.createElement('div');
        this.liveRegion.className = 'qaap-user-mcp-live';
        this.liveRegion.setAttribute('role', 'status');
        this.liveRegion.setAttribute('aria-live', 'polite');

        this.menu = new UserMcpMenuPanel({
            anchorOf: key => this.installedAnchor(key),
            onClosed: key => this.installedAnchor(key)?.setAttribute('aria-expanded', 'false'),
        });
        this.toDispose.push(this.menu);

        this.node.append(header, tabs, this.form, this.installedPane, this.recommendedPane, this.liveRegion);
        this.toDispose.push(options.service.onDidChange(() => this.render()));
        const localChanges = options.onDidChangeLocalServers?.(() => this.render());
        if (localChanges) {
            this.toDispose.push(localChanges);
        }
        // A press outside the open card menu closes it (focus stays where the press put it).
        const outside = (event: Event): void => {
            const open = this.openMenuEntryId;
            if (open && !(event.target instanceof Node && this.recommendedGrid.querySelector(`.qaap-user-mcp-reco-item[data-entry-id="${open}"]`)?.contains(event.target))) {
                this.openMenuEntryId = undefined;
                this.prompts.delete(this.recommendedKey({ id: open } as QaapRecommendedMcpEntry));
                this.renderRecommended();
            }
        };
        document.addEventListener('pointerdown', outside, true);
        this.toDispose.push(Disposable.create(() => document.removeEventListener('pointerdown', outside, true)));
    }

    // ---- tabs and recommended --------------------------------------------------------------------------------

    /** The tab that is showing. */
    get tab(): MobileWorkHubUserMcpTab {
        return this.activeTab;
    }

    setTab(tab: MobileWorkHubUserMcpTab): void {
        this.activeTab = tab;
        for (const [id, button] of this.tabButtons) {
            const active = id === tab;
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
            button.classList.toggle('theia-mod-active', active);
        }
        this.openMenuEntryId = undefined;
        this.menu.hide(false);
        if (tab === 'recommended') {
            this.highlightedServerId = undefined;
        }
        this.installedPane.hidden = tab !== 'installed';
        this.recommendedPane.hidden = tab !== 'recommended';
        // What the panel holds next to this section (the summary and the upstream widget) belongs to Installed.
        this.node.parentElement?.classList.toggle('theia-mod-mcp-recommended', tab === 'recommended');
        if (tab === 'recommended') {
            this.renderRecommended();
        }
    }

    protected createTabs(): HTMLElement {
        const tablist = document.createElement('div');
        tablist.className = 'qaap-user-mcp-tabs';
        tablist.setAttribute('role', 'tablist');
        tablist.setAttribute('aria-label', nls.localize('qaap/userMcp/tabs/label', 'MCP servers'));
        const tabs: ReadonlyArray<readonly [MobileWorkHubUserMcpTab, string]> = [
            ['installed', nls.localize('qaap/userMcp/tabs/installed', 'Installed')],
            ['recommended', nls.localize('qaap/userMcp/tabs/recommended', 'Recommended')],
        ];
        for (const [id, label] of tabs) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'qaap-user-mcp-tab';
            button.id = `qaap-user-mcp-tab-${id}`;
            button.dataset.tab = id;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-controls', `qaap-user-mcp-panel-${id}`);
            button.setAttribute('aria-selected', String(id === this.activeTab));
            button.tabIndex = id === this.activeTab ? 0 : -1;
            button.classList.toggle('theia-mod-active', id === this.activeTab);
            button.textContent = label;
            button.addEventListener('click', () => this.setTab(id));
            button.addEventListener('keydown', event => {
                if (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    const next: MobileWorkHubUserMcpTab = event.key === 'ArrowLeft' || event.key === 'Home' ? 'installed' : 'recommended';
                    this.setTab(next);
                    this.tabButtons.get(next)?.focus();
                }
            });
            this.tabButtons.set(id, button);
            tablist.append(button);
        }
        return tablist;
    }

    protected createPane(tab: MobileWorkHubUserMcpTab): HTMLElement {
        const pane = document.createElement('div');
        pane.className = `qaap-user-mcp-pane qaap-user-mcp-pane-${tab}`;
        pane.id = `qaap-user-mcp-panel-${tab}`;
        pane.setAttribute('role', 'tabpanel');
        pane.setAttribute('aria-labelledby', `qaap-user-mcp-tab-${tab}`);
        return pane;
    }

    /** What is already installed: the gateway's servers (by address) and the local ones. */
    protected installedServers(): Array<{ name?: string; url?: string }> {
        const remote = this.options.service.getViews().map(view => ({ name: view.server.name, url: view.server.target }));
        return [...remote, ...(this.options.localServers?.() ?? [])];
    }

    /** The gateway servers a recommended entry stands for (matched by address or name). */
    protected remoteMatches(entry: QaapRecommendedMcpEntry): QaapUserMcpServerView[] {
        return this.options.service.getViews()
            .filter(view => QaapRecommendedMcp.isInstalled(entry, [{ name: view.server.name, url: view.server.target }]));
    }

    /** The names of the local (`ai-features.mcp.mcpServers`) servers a recommended entry stands for. */
    protected localMatches(entry: QaapRecommendedMcpEntry): string[] {
        return (this.options.localServers?.() ?? [])
            .filter(server => QaapRecommendedMcp.isInstalled(entry, [server]))
            .flatMap(server => server.name ? [server.name] : []);
    }

    /** Rebuilds the cards (filtered by the search box); the search box itself is left alone so it keeps focus. */
    protected renderRecommended(): void {
        const active = document.activeElement;
        if (!this.pendingRecommendedFocus && active instanceof HTMLElement && this.recommendedGrid.contains(active) && active.dataset.action) {
            const entryId = active.closest<HTMLElement>('[data-entry-id]')?.dataset.entryId;
            if (entryId) {
                this.pendingRecommendedFocus = { entryId, action: active.dataset.action };
            }
        }
        this.recommendedGrid.replaceChildren();
        const entries = QaapRecommendedMcp.search(this.searchInput.value);
        if (entries.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'q-empty qaap-user-mcp-reco-empty';
            empty.textContent = nls.localize('qaap/userMcp/recommended/none', 'No recommended MCPs match your search.');
            this.recommendedGrid.append(empty);
            return;
        }
        for (const entry of entries) {
            this.recommendedGrid.append(this.createCard(entry));
        }
        const focus = this.pendingRecommendedFocus;
        this.pendingRecommendedFocus = undefined;
        if (focus) {
            const card = Array.from(this.recommendedGrid.children).find(child => (child as HTMLElement).dataset.entryId === focus.entryId);
            card?.querySelector<HTMLElement>(`[data-action="${focus.action}"]`)?.focus();
        }
    }

    protected recommendedKey(entry: QaapRecommendedMcpEntry): string {
        return `reco:${entry.id}`;
    }

    /**
     * One recommended server, as a single compact button: its mark, its name and, when installed, a check. A card that
     * is not installed opens the Add form. An installed card never does (no duplicates): it opens a small menu with
     * "Manage" (jump to Installed) and, where it can be removed here, "Uninstall", after which the card is a plain
     * recommendation again.
     */
    protected createCard(entry: QaapRecommendedMcpEntry): HTMLElement {
        const remote = this.remoteMatches(entry);
        const local = this.localMatches(entry);
        const installed = remote.length > 0 || local.length > 0;
        const canUninstall = remote.length > 0 || (local.length > 0 && !!this.options.removeLocalServer);
        const key = this.recommendedKey(entry);
        const item = document.createElement('div');
        item.className = 'qaap-user-mcp-reco-item';
        item.dataset.entryId = entry.id;

        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'qaap-user-mcp-reco-card';
        card.dataset.entryId = entry.id;
        card.dataset.installed = String(installed);
        card.dataset.action = installed ? 'menu' : 'add';
        card.disabled = this.busy.has(key);
        card.setAttribute('aria-label', installed
            ? nls.localize('qaap/userMcp/recommended/installedLabel', '{0}, installed', entry.name)
            : nls.localize('qaap/userMcp/recommended/addLabel', 'Add {0}', entry.name));
        const name = document.createElement('span');
        name.className = 'qaap-user-mcp-reco-name';
        name.textContent = entry.name;
        card.append(createQaapMcpMark(entry.id, entry.name), name);
        const menuOpen = installed && this.openMenuEntryId === entry.id;
        if (installed) {
            const check = document.createElement('span');
            check.className = 'codicon codicon-check qaap-user-mcp-reco-installed';
            check.setAttribute('aria-hidden', 'true');
            card.append(check);
            card.setAttribute('aria-haspopup', 'true');
            card.setAttribute('aria-expanded', String(menuOpen));
            card.addEventListener('click', () => {
                this.openMenuEntryId = menuOpen ? undefined : entry.id;
                this.recommendedProblems.delete(entry.id);
                this.pendingRecommendedFocus = { entryId: entry.id, action: menuOpen ? 'menu' : 'manage' };
                this.renderRecommended();
            });
        } else {
            card.addEventListener('click', () => this.openRecommended(entry));
        }
        item.append(card);

        if (menuOpen) {
            item.append(this.prompts.get(key) ? this.createUninstallPrompt(entry) : this.createCardMenu(entry, canUninstall));
            item.addEventListener('keydown', event => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    this.closeCardMenu(entry);
                }
            });
        }
        const problem = this.recommendedProblems.get(entry.id);
        if (problem) {
            item.append(this.createNotice({ text: problem }));
        }
        return item;
    }

    /** Closes the card's menu (and any pending uninstall question) and gives focus back to the card. */
    protected closeCardMenu(entry: QaapRecommendedMcpEntry): void {
        this.openMenuEntryId = undefined;
        this.prompts.delete(this.recommendedKey(entry));
        this.pendingRecommendedFocus = { entryId: entry.id, action: 'menu' };
        this.renderRecommended();
    }

    protected createCardMenu(entry: QaapRecommendedMcpEntry, canUninstall: boolean): HTMLElement {
        const menu = document.createElement('div');
        menu.className = 'qaap-user-mcp-reco-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', entry.name);
        const items: HTMLButtonElement[] = [
            this.createCardButton('manage', nls.localize('qaap/userMcp/recommended/manage', 'Manage'),
                nls.localize('qaap/userMcp/recommended/manageLabel', 'Manage {0}', entry.name), false, () => {
                    this.openMenuEntryId = undefined;
                    this.focusInstalled(entry);
                }, 'secondary'),
        ];
        if (canUninstall) {
            items.push(this.createCardButton('uninstall', nls.localize('qaap/userMcp/recommended/uninstall', 'Uninstall'),
                nls.localize('qaap/userMcp/recommended/uninstallLabel', 'Uninstall {0}', entry.name), false, () => {
                    this.recommendedProblems.delete(entry.id);
                    this.prompts.set(this.recommendedKey(entry), { kind: 'remove' });
                    this.pendingRecommendedFocus = { entryId: entry.id, action: 'cancel' };
                    this.renderRecommended();
                }, 'secondary qaap-user-mcp-danger'));
        }
        for (const button of items) {
            button.setAttribute('role', 'menuitem');
            button.addEventListener('keydown', event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    const index = items.indexOf(button);
                    items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
                }
            });
        }
        menu.append(...items);
        return menu;
    }

    protected createCardButton(action: string, text: string, label: string, disabled: boolean, onClick: () => void, variant = 'secondary'): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `theia-button ${variant} qaap-user-mcp-reco-button`;
        button.dataset.action = action;
        button.textContent = text;
        button.setAttribute('aria-label', label);
        button.disabled = disabled;
        button.addEventListener('click', onClick);
        return button;
    }

    protected createUninstallPrompt(entry: QaapRecommendedMcpEntry): HTMLElement {
        const key = this.recommendedKey(entry);
        const box = document.createElement('div');
        box.className = 'qaap-user-mcp-prompt qaap-user-mcp-reco-menu';
        box.setAttribute('role', 'alertdialog');
        box.setAttribute('aria-label', nls.localize('qaap/userMcp/recommended/uninstallLabel', 'Uninstall {0}', entry.name));
        const message = document.createElement('p');
        message.className = 'qaap-user-mcp-prompt-text';
        message.textContent = nls.localize('qaap/userMcp/recommended/uninstallPrompt', 'Uninstall {0}? Its sign-in is deleted too.', entry.name);
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-actions';
        const confirm = this.createCardButton('confirm', nls.localize('qaap/userMcp/recommended/uninstall', 'Uninstall'),
            nls.localize('qaap/userMcp/recommended/uninstallLabel', 'Uninstall {0}', entry.name), false, () => {
                this.prompts.delete(key);
                this.openMenuEntryId = undefined;
                void this.runUninstall(entry);
            }, 'main qaap-user-mcp-danger');
        const cancel = this.createCardButton('cancel', nls.localizeByDefault('Cancel'), nls.localizeByDefault('Cancel'), false, () => this.closeCardMenu(entry));
        actions.append(confirm, cancel);
        box.append(message, actions);
        return box;
    }

    /** Removes every server the entry stands for (gateway and local) and turns its card back into a recommendation. */
    protected async runUninstall(entry: QaapRecommendedMcpEntry): Promise<void> {
        const key = this.recommendedKey(entry);
        this.recommendedProblems.delete(entry.id);
        this.busy.add(key);
        this.renderRecommended();
        let problem: string | undefined;
        try {
            for (const view of this.remoteMatches(entry)) {
                await this.options.service.client.remove(view.server.id);
            }
            const removeLocal = this.options.removeLocalServer;
            if (removeLocal) {
                for (const name of this.localMatches(entry)) {
                    await removeLocal(name);
                }
            }
        } catch (error) {
            problem = this.messageOf(error);
        }
        try {
            await this.options.service.refresh();
        } catch {
            // The next change event refreshes the list again.
        }
        this.busy.delete(key);
        if (problem) {
            this.recommendedProblems.set(entry.id, problem);
        }
        this.announce(problem ?? nls.localize('qaap/userMcp/recommended/uninstalled', '{0} uninstalled.', entry.name));
        this.pendingRecommendedFocus = { entryId: entry.id, action: problem ? 'menu' : 'add' };
        this.render();
    }

    /** Says something to screen readers without moving focus. */
    protected announce(text: string): void {
        this.liveRegion.textContent = '';
        this.liveRegion.textContent = text;
    }

    /** "Manage": shows the Installed tab with the entry's server highlighted. */
    protected focusInstalled(entry: QaapRecommendedMcpEntry): void {
        this.showInstalled(this.remoteMatches(entry)[0]?.server.id);
    }

    /** Switches to Installed and highlights (and focuses) the server's row, when it is one of the gateway's. */
    protected showInstalled(serverId: string | undefined): void {
        this.highlightedServerId = serverId;
        this.setTab('installed');
        this.render();
        const row = serverId ? Array.from(this.list.children).find(child => (child as HTMLElement).dataset.serverId === serverId) as HTMLElement | undefined : undefined;
        if (row) {
            row.tabIndex = -1;
            row.scrollIntoView?.({ block: 'nearest' });
            row.focus();
        } else {
            this.tabButtons.get('installed')?.focus();
        }
    }

    /** Opens the Add form already filled with a recommended server. */
    openRecommended(entry: QaapRecommendedMcpEntry): void {
        this.openForm(entry);
    }

    /** Loads the list (importing the old preference once) and keeps the statuses live while the section is shown. */
    async show(): Promise<void> {
        this.toDispose.push(this.options.service.retainLive());
        this.render();
        await this.options.service.ensureReady();
        this.render();
    }

    dispose(): void {
        this.toDispose.forEach(disposable => disposable.dispose());
        this.toDispose.length = 0;
        this.node.remove();
    }

    // ---- rendering -------------------------------------------------------------------------------------------

    render(): void {
        this.renderInstalled();
        this.menu.refresh((menu, key) => this.fillInstalledMenu(menu, key));
        this.focusPendingInstalled();
    }

    /** Puts the focus back on the control a card's menu action asked for, once the card is rebuilt. */
    protected focusPendingInstalled(): void {
        const pending = this.pendingInstalledFocus;
        this.pendingInstalledFocus = undefined;
        if (!pending) {
            return;
        }
        const item = Array.from(this.list.children).find(child => (child as HTMLElement).dataset.itemKey === pending.key);
        item?.querySelector<HTMLElement>(pending.selector)?.focus();
    }

    /** Rebuilds the Installed list: the cards, the loading and empty states. */
    protected renderInstalled(): void {
        this.list.replaceChildren();
        this.list.classList.remove('theia-mod-empty');
        const { service } = this.options;
        // Where only remote servers work, the upstream widget's "Add MCP Server" (command) and registry buttons would
        // mislead: the panel's class lets the stylesheet hide them (see qaap-user-mcp.css).
        this.node.parentElement?.classList.toggle('theia-mod-no-local-mcp', service.isLoaded() && !service.supportsLocalServers());
        this.node.parentElement?.classList.toggle('theia-mod-mcp-recommended', this.activeTab === 'recommended');
        if (this.activeTab === 'recommended') {
            this.renderRecommended();
        }
        const views = service.getViews();
        if (!service.isLoaded()) {
            const skeleton = document.createElement('div');
            skeleton.className = 'q-skeleton qaap-user-mcp-skeleton';
            skeleton.setAttribute('aria-hidden', 'true');
            this.list.append(skeleton);
            return;
        }
        this.list.classList.remove('theia-mod-empty');
        const locals = this.localOnlyServers();
        if (views.length === 0 && service.hasLoadFailed()) {
            const failed = document.createElement('div');
            failed.className = 'q-empty qaap-user-mcp-empty';
            failed.textContent = nls.localize('qaap/userMcp/loadFailed', 'Remote MCP servers are not available right now.');
            this.list.append(failed);
        } else if (views.length === 0 && locals.length === 0) {
            this.list.classList.add('theia-mod-empty');
            this.list.append(this.createEmptyState());
            return;
        }
        for (const view of views) {
            this.list.append(this.createInstalledCard(view));
        }
        for (const server of locals) {
            this.list.append(this.createLocalCard(server));
        }
    }

    /** The local servers that are not also a gateway server (the same address or name shows once, as the gateway's row). */
    protected localOnlyServers(): Array<{ readonly name: string; readonly url?: string; readonly label?: string; readonly plugin?: boolean }> {
        const remote = this.options.service.getViews().map(view => ({
            name: QaapRecommendedMcp.normalizeText(view.server.name),
            url: QaapRecommendedMcp.normalizeUrl(view.server.target),
        }));
        const result: Array<{ readonly name: string; readonly url?: string; readonly label?: string; readonly plugin?: boolean }> = [];
        for (const server of this.options.localServers?.() ?? []) {
            if (!server.name) {
                continue;
            }
            const name = QaapRecommendedMcp.normalizeText(server.name);
            const url = server.url ? QaapRecommendedMcp.normalizeUrl(server.url) : undefined;
            if (!remote.some(item => item.name === name || (url !== undefined && item.url === url))) {
                result.push({ ...server, name: server.name });
            }
        }
        return result;
    }

    /** A local (`ai-features.mcp.mcpServers`) server as an Installed card: its mark, its name and source caption; "⋯" holds Uninstall. */
    protected createLocalCard(server: LocalServer): HTMLElement {
        const key = `local:${server.name}`;
        const label = server.label ?? server.name;
        const status = document.createElement('div');
        status.className = 'qaap-user-mcp-card-status theia-mod-muted';
        status.textContent = server.plugin ? nls.localize('qaap/userMcp/source/plugin', 'Plugin') : nls.localize('qaap/userMcp/source/local', 'Local');
        const card = this.createInstalledCardShell(key, label, resolveQaapMcpIconId({ name: server.name, url: server.url }), status, !!this.options.removeLocalServer);
        const item = document.createElement('div');
        item.className = 'qaap-user-mcp-reco-item qaap-user-mcp-installed-item';
        item.dataset.itemKey = key;
        item.dataset.localName = server.name;
        item.append(card);
        if (this.prompts.has(key)) {
            item.append(this.createLocalPrompt(server, label, key));
        }
        const notice = this.notices.get(key);
        if (notice) {
            item.append(this.createNotice(notice));
        }
        return item;
    }

    /** The question under a local card: "Uninstall X? It is removed from your MCP servers." */
    protected createLocalPrompt(server: LocalServer, label: string, key: string): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-user-mcp-prompt';
        box.setAttribute('role', 'alertdialog');
        const message = document.createElement('p');
        message.className = 'qaap-user-mcp-prompt-text';
        message.textContent = nls.localize('qaap/userMcp/local/uninstallPrompt', 'Uninstall {0}? It is removed from your MCP servers.', label);
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-actions';
        const confirm = this.createCardButton('confirm', nls.localize('qaap/userMcp/recommended/uninstall', 'Uninstall'),
            nls.localize('qaap/userMcp/recommended/uninstallLabel', 'Uninstall {0}', label), false, () => {
                this.prompts.delete(key);
                void this.runUninstallLocal(server.name, label);
            }, 'main qaap-user-mcp-danger');
        const cancel = this.createCardButton('cancel', nls.localizeByDefault('Cancel'), nls.localizeByDefault('Cancel'), false, () => {
            this.prompts.delete(key);
            this.render();
        });
        actions.append(confirm, cancel);
        box.append(message, actions);
        return box;
    }

    /** The gateway and local servers an Installed card can stand for, by its key (a server id, or `local:<name>`). */
    protected installedTarget(key: string): InstalledTarget | undefined {
        const view = this.options.service.getViews().find(item => item.server.id === key);
        if (view) {
            return { kind: 'remote', name: view.server.name, host: QaapUserMcpView.hostOf(view.server.target) ?? '', view };
        }
        const server = this.localOnlyServers().find(item => `local:${item.name}` === key);
        if (server) {
            return { kind: 'local', name: server.label ?? server.name, host: server.url ? QaapUserMcpView.hostOf(server.url) ?? '' : '', server };
        }
        return undefined;
    }

    protected async runUninstallLocal(name: string, label: string): Promise<void> {
        const key = `local:${name}`;
        this.notices.delete(key);
        this.busy.add(key);
        this.render();
        try {
            await this.options.removeLocalServer?.(name);
            this.announce(nls.localize('qaap/userMcp/recommended/uninstalled', '{0} uninstalled.', label));
        } catch (error) {
            this.notices.set(key, { text: this.messageOf(error) });
        }
        this.busy.delete(key);
        this.render();
    }

    /** Nothing installed anywhere: a dashed box with a way to the recommended servers. */
    protected createEmptyState(): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-user-mcp-empty-state';
        const tile = document.createElement('span');
        tile.className = 'codicon codicon-extensions qaap-user-mcp-empty-state-icon';
        tile.setAttribute('aria-hidden', 'true');
        const title = document.createElement('p');
        title.className = 'qaap-user-mcp-empty-state-title';
        title.textContent = nls.localize('qaap/userMcp/emptyTitle', 'No MCP servers yet');
        const browse = document.createElement('button');
        browse.type = 'button';
        browse.className = 'theia-button qaap-user-mcp-browse qaap-user-mcp-light-button';
        browse.dataset.action = 'browse';
        browse.textContent = nls.localize('qaap/userMcp/browse', 'Browse');
        browse.addEventListener('click', () => {
            this.setTab('recommended');
            this.searchInput.focus();
        });
        box.append(tile, title, browse);
        return box;
    }

    /**
     * One gateway server as an Installed card, the same shape as a Recommended card: the mark, the name over a status
     * line and the "⋯" menu. A question or a notice (and the detail of a problem) sits under the card, only while active.
     */
    protected createInstalledCard(view: QaapUserMcpServerView): HTMLElement {
        const { server } = view;
        const presentation = QaapUserMcpView.present(view);
        // A note about a sign-in that is over (connected, or the page expired) must not outlive it.
        if (this.notices.get(server.id)?.signIn && (view.status.state === 'connected' || view.status.detail === 'sign-in-expired')) {
            this.notices.delete(server.id);
        }
        const item = document.createElement('div');
        item.className = 'qaap-user-mcp-reco-item qaap-user-mcp-installed-item';
        item.dataset.itemKey = server.id;
        item.dataset.serverId = server.id;
        item.dataset.state = view.status.state;
        item.classList.toggle('theia-mod-highlight', this.highlightedServerId === server.id);
        item.append(this.createInstalledCardShell(server.id, server.name,
            resolveQaapMcpIconId({ name: server.name, url: server.target }), this.createStatus(view, presentation), true));
        // The detail (an error, a blocked host, a sign-in that expired) is on the status line; only a question or a notice sits below.
        const prompt = this.prompts.get(server.id);
        if (prompt) {
            item.append(this.createPrompt(view, prompt, presentation.blockedHostAdvertised === true));
        }
        const notice = this.notices.get(server.id);
        if (notice) {
            item.append(this.createNotice(notice));
        }
        return item;
    }

    /**
     * The status line under a name: a dot and one line of text ("Connected · 5 tools", "Error · Connection refused").
     * The text is clipped with an ellipsis and keeps the whole sentence as its title. A server that needs a sign-in
     * shows "Sign in" instead, as a small text button that starts the connect at once (inside the click).
     */
    protected createStatus(view: QaapUserMcpServerView, presentation: QaapUserMcpPresentation): HTMLElement {
        const status = document.createElement('div');
        status.className = `qaap-user-mcp-card-status theia-mod-${presentation.tone}`;
        const dot = document.createElement('span');
        dot.className = 'qaap-user-mcp-card-dot';
        dot.setAttribute('aria-hidden', 'true');
        status.append(dot);
        if (view.status.state === 'needs-sign-in') {
            const signIn = document.createElement('button');
            signIn.type = 'button';
            signIn.className = 'qaap-user-mcp-card-signin';
            signIn.dataset.action = 'connect';
            signIn.textContent = nls.localize('qaap/userMcp/card/signIn', 'Sign in');
            signIn.setAttribute('aria-label', nls.localize('qaap/userMcp/card/signInLabel', 'Sign in to {0}', view.server.name));
            signIn.disabled = this.busy.has(view.server.id);
            signIn.addEventListener('click', () => this.onAction('connect', view, signIn));
            status.append(signIn);
            if (presentation.detail) {
                status.append(this.createStatusText(presentation.detail));
            }
            return status;
        }
        status.append(this.createStatusText(this.statusTextOf(presentation)));
        return status;
    }

    protected createStatusText(text: string): HTMLElement {
        const span = document.createElement('span');
        span.className = 'qaap-user-mcp-card-status-text';
        span.textContent = text;
        span.title = text;
        return span;
    }

    /** The card every Installed server shares: the mark, the name over its status line, and the "⋯" button when it has a menu. */
    protected createInstalledCardShell(key: string, name: string, iconId: string, status: HTMLElement, withMenu: boolean): HTMLElement {
        const card = document.createElement('div');
        card.className = 'qaap-user-mcp-reco-card qaap-user-mcp-installed-card';
        const text = document.createElement('div');
        text.className = 'qaap-user-mcp-installed-text';
        const title = document.createElement('span');
        title.className = 'qaap-user-mcp-reco-name';
        title.textContent = name;
        text.append(title, status);
        card.append(createQaapMcpMark(iconId, name), text);
        if (withMenu) {
            card.append(this.createMoreButton(key, name));
        }
        return card;
    }

    protected createMoreButton(key: string, name: string): HTMLButtonElement {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'qaap-user-mcp-card-more';
        more.dataset.menuKey = key;
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-expanded', String(this.menu.key === key));
        more.setAttribute('aria-label', nls.localize('qaap/userMcp/card/more', 'More actions for {0}', name));
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-kebab-vertical';
        icon.setAttribute('aria-hidden', 'true');
        more.append(icon);
        more.addEventListener('click', () => this.toggleInstalledMenu(key, more));
        return more;
    }

    /** The "⋯" button: opens the card's menu, or closes it when it is already open for this card. */
    protected toggleInstalledMenu(key: string, anchor: HTMLElement): void {
        if (this.menu.key === key) {
            this.menu.hide(true);
            return;
        }
        this.menu.show(key, anchor, this.installedTarget(key)?.name ?? '', (menu, id) => this.fillInstalledMenu(menu, id));
        anchor.setAttribute('aria-expanded', 'true');
    }

    protected installedAnchor(key: string): HTMLElement | undefined {
        return Array.from(this.list.querySelectorAll<HTMLElement>('.qaap-user-mcp-card-more')).find(button => button.dataset.menuKey === key);
    }

    /** An action picked from the "⋯" menu. The menu closes first; the question or notice it leads to sits under the card. */
    protected chooseAction(action: QaapUserMcpRowAction, view: QaapUserMcpServerView, item: HTMLButtonElement): void {
        const asks = action === 'allow-host' || action === 'sign-out' || action === 'remove';
        this.pendingInstalledFocus = {
            key: view.server.id,
            selector: asks ? '.qaap-user-mcp-prompt button[data-action="confirm"]' : '.qaap-user-mcp-card-more',
        };
        this.menu.hide(false);
        this.onAction(action, view, item);
    }

    protected actionLabel(action: QaapUserMcpRowAction, view: QaapUserMcpServerView): string {
        switch (action) {
            case 'connect':
                return nls.localize('qaap/userMcp/action/connect', 'Connect');
            case 'allow-host':
                return nls.localize('qaap/userMcp/action/allowHost', 'Allow access…');
            case 'disconnect':
                return nls.localize('qaap/userMcp/action/disconnect', 'Disconnect');
            case 'sign-out':
                return nls.localize('qaap/userMcp/action/signOut', 'Sign out');
            case 'remove':
            default:
                return nls.localize('qaap/userMcp/action/remove', 'Remove');
        }
    }

    protected createPrompt(view: QaapUserMcpServerView, prompt: RowPrompt, advertised: boolean): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-user-mcp-prompt';
        box.setAttribute('role', 'alertdialog');
        const message = document.createElement('p');
        message.className = 'qaap-user-mcp-prompt-text';
        let confirmLabel: string;
        switch (prompt.kind) {
            case 'allow-host':
                message.textContent = nls.localize('qaap/userMcp/prompt/allowHost', 'Allow your workspace to reach {0}?', prompt.host);
                if (advertised) {
                    message.textContent += ` ${nls.localize('qaap/userMcp/prompt/allowAdvertised',
                        'The server asked for this host; it is not the server\'s own address. Allowing it applies to your whole workspace, agents included.')}`;
                }
                confirmLabel = nls.localize('qaap/userMcp/prompt/allow', 'Allow and connect');
                break;
            case 'sign-out':
                message.textContent = nls.localize('qaap/userMcp/prompt/signOut', 'Sign out of {0}? Agents lose access until you connect again.', view.server.name);
                confirmLabel = nls.localize('qaap/userMcp/action/signOut', 'Sign out');
                break;
            case 'remove':
            default:
                message.textContent = nls.localize('qaap/userMcp/prompt/remove', 'Remove {0}? Its sign-in is deleted too.', view.server.name);
                confirmLabel = nls.localize('qaap/userMcp/action/remove', 'Remove');
                break;
        }
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-actions';
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = prompt.kind === 'allow-host' ? 'theia-button main' : 'theia-button main qaap-user-mcp-danger';
        confirm.dataset.action = 'confirm';
        confirm.textContent = confirmLabel;
        confirm.addEventListener('click', () => this.onConfirm(prompt, view));
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-button secondary';
        cancel.dataset.action = 'cancel';
        cancel.textContent = nls.localizeByDefault('Cancel');
        cancel.addEventListener('click', () => {
            this.prompts.delete(view.server.id);
            this.render();
        });
        actions.append(confirm, cancel);
        box.append(message, actions);
        return box;
    }

    protected createNotice(notice: { readonly text: string; readonly href?: string }): HTMLElement {
        const line = document.createElement('div');
        line.className = 'qaap-user-mcp-notice';
        line.setAttribute('role', 'status');
        line.append(notice.text);
        if (notice.href) {
            line.append(' ');
            const link = document.createElement('a');
            link.className = 'qaap-user-mcp-notice-link';
            // The URL was validated by the connect flow (https, public host); the page never gets `window.opener`.
            link.href = notice.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = nls.localize('qaap/userMcp/openSignIn', 'Open the sign-in page');
            line.append(link);
        }
        return line;
    }

    /** The content of a "⋯" menu: its name and host, the actions its state offers, then the two tool settings. */
    protected fillInstalledMenu(menu: HTMLElement, key: string): void {
        const target = this.installedTarget(key);
        if (!target) {
            return;
        }
        menu.append(this.createMenuHead(target.name, target.host, target.kind === 'remote' ? this.statusTextOf(QaapUserMcpView.present(target.view)) : ''));
        if (target.kind === 'local') {
            if (this.options.removeLocalServer) {
                menu.append(this.createMenuAction('uninstall-local', nls.localize('qaap/userMcp/recommended/uninstall', 'Uninstall'), true, false, () => {
                    this.menu.hide(false);
                    this.prompts.set(key, { kind: 'remove' });
                    this.pendingInstalledFocus = { key, selector: '.qaap-user-mcp-prompt button[data-action="confirm"]' };
                    this.render();
                }));
            }
            return;
        }
        const { view } = target;
        const presentation = QaapUserMcpView.present(view);
        const busy = this.busy.has(view.server.id);
        for (const action of presentation.actions) {
            menu.append(this.createMenuAction(action, this.actionLabel(action, view), action === 'remove', busy,
                item => this.chooseAction(action, view, item)));
        }
        menu.append(this.createMenuSeparator());
        // The defaults are the registry's (`ask`, `conversation`): a view that lacks the field must still show a checked choice.
        menu.append(this.createMenuGroup(nls.localize('qaap/userMcp/policy/label', 'Tool approvals'), 'policy', [
            ['ask', nls.localize('qaap/userMcp/policy/ask', 'Ask every time')],
            ['allow', nls.localize('qaap/userMcp/policy/allow', 'Allow read-only tools')],
        ], view.server.policy === 'allow' ? 'allow' : 'ask', busy, value => void this.changePolicy(view, value === 'allow' ? 'allow' : 'ask')));
        menu.append(this.createMenuSeparator());
        menu.append(this.createMenuGroup(nls.localize('qaap/userMcp/attach/label', 'Availability'), 'attach', [
            ['conversation', nls.localize('qaap/userMcp/attach/conversation', 'Only where I switch it on')],
            ['always', nls.localize('qaap/userMcp/attach/always', 'Every conversation I start')],
        ], this.attachModeOf(view), busy, value => void this.changeAttachMode(view, value === 'always' ? 'always' : 'conversation')));
    }

    /** The attach mode of a view: `always` when it says so, else the registry's default (`conversation`), also when the value is missing or unknown. */
    protected attachModeOf(view: QaapUserMcpServerView): QaapUserMcpAttachMode {
        return view.server.attachMode === 'always' ? 'always' : 'conversation';
    }

    /** The status line as one sentence: "Error · Connection refused", "Connected · 5 tools". */
    protected statusTextOf(presentation: QaapUserMcpPresentation): string {
        return presentation.detail ? `${presentation.label} · ${presentation.detail}` : presentation.label;
    }

    protected createMenuHead(name: string, host: string, status: string): HTMLElement {
        const head = document.createElement('div');
        head.className = 'qaap-user-mcp-menu-head';
        head.setAttribute('role', 'presentation');
        const title = document.createElement('span');
        title.className = 'qaap-user-mcp-menu-name';
        title.textContent = name;
        head.append(title);
        if (host) {
            const sub = document.createElement('span');
            sub.className = 'qaap-user-mcp-host';
            sub.textContent = host;
            head.append(sub);
        }
        if (status) {
            // The complete status line: the card shows it clipped, the menu shows all of it.
            const line = document.createElement('span');
            line.className = 'qaap-user-mcp-menu-status';
            line.textContent = status;
            head.append(line);
        }
        return head;
    }

    protected createMenuSeparator(): HTMLElement {
        const separator = document.createElement('div');
        separator.className = 'qaap-user-mcp-menu-sep';
        separator.setAttribute('role', 'separator');
        return separator;
    }

    protected createMenuAction(action: string, label: string, danger: boolean, disabled: boolean, onSelect: (item: HTMLButtonElement) => void): HTMLButtonElement {
        const button = this.createMenuButton('menuitem', `action:${action}`, label, danger, disabled, onSelect);
        button.dataset.action = action;
        return button;
    }

    /** A tool setting: a radio item in a labelled group. Choosing it keeps the menu open. */
    protected createMenuGroup(label: string, group: string, options: ReadonlyArray<readonly [string, string]>, current: string,
        disabled: boolean, onPick: (value: string) => void): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-user-mcp-menu-group';
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', label);
        const title = document.createElement('div');
        title.className = 'qaap-user-mcp-menu-group-label';
        title.setAttribute('aria-hidden', 'true');
        title.textContent = label;
        wrap.append(title);
        for (const [value, text] of options) {
            const radio = this.createMenuButton('menuitemradio', `${group}:${value}`, text, false, disabled, () => onPick(value));
            radio.dataset.group = group;
            radio.dataset.value = value;
            radio.setAttribute('aria-checked', String(value === current));
            if (value === current) {
                const check = document.createElement('span');
                check.className = 'codicon codicon-check qaap-user-mcp-menu-check';
                check.setAttribute('aria-hidden', 'true');
                radio.append(check);
            }
            wrap.append(radio);
        }
        return wrap;
    }

    protected createMenuButton(role: 'menuitem' | 'menuitemradio', menuKey: string, label: string, danger: boolean, disabled: boolean,
        onSelect: (item: HTMLButtonElement) => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = danger ? 'qaap-user-mcp-menu-item qaap-user-mcp-danger' : 'qaap-user-mcp-menu-item';
        button.setAttribute('role', role);
        button.dataset.menuKey = menuKey;
        button.setAttribute('aria-disabled', String(disabled));
        const text = document.createElement('span');
        text.className = 'qaap-user-mcp-menu-label';
        text.textContent = label;
        button.append(text);
        button.addEventListener('click', () => {
            if (!disabled) {
                onSelect(button);
            }
        });
        return button;
    }

    // ---- row actions -----------------------------------------------------------------------------------------

    protected onAction(action: QaapUserMcpRowAction, view: QaapUserMcpServerView, button: HTMLButtonElement): void {
        const id = view.server.id;
        switch (action) {
            case 'connect':
                // Synchronous start: the sign-in window is reserved inside this click.
                this.runConnect(view);
                break;
            case 'allow-host': {
                const presentation = QaapUserMcpView.present(view);
                if (presentation.blockedHost) {
                    this.prompts.set(id, { kind: 'allow-host', host: presentation.blockedHost, advertised: presentation.blockedHostAdvertised === true });
                    this.render();
                }
                break;
            }
            case 'disconnect':
                void this.runDisconnect(view, false);
                break;
            case 'sign-out':
                this.prompts.set(id, { kind: 'sign-out' });
                this.render();
                break;
            case 'remove':
            default:
                this.prompts.set(id, { kind: 'remove' });
                this.render();
                break;
        }
        button.blur();
    }

    protected onConfirm(prompt: RowPrompt, view: QaapUserMcpServerView): void {
        const id = view.server.id;
        this.prompts.delete(id);
        switch (prompt.kind) {
            case 'allow-host':
                // The window is reserved first (inside this click), then the host is allowed, then the sign-in starts.
                this.runConnect(view, async () => {
                    await this.options.egress.add(prompt.host, 'user-mcp');
                });
                break;
            case 'sign-out':
                void this.runDisconnect(view, true);
                break;
            case 'remove':
            default:
                void this.runRemove(view);
                break;
        }
    }

    /** Must be called synchronously from a click handler. */
    protected runConnect(view: QaapUserMcpServerView, prepare?: () => Promise<void>): void {
        const id = view.server.id;
        this.notices.delete(id);
        this.busy.add(id);
        this.render();
        let outcome: Promise<QaapUserMcpConnectOutcome>;
        try {
            outcome = this.options.connectFlow.start(id, prepare);
        } catch (error) {
            this.finishAction(id, this.messageOf(error));
            return;
        }
        void outcome.then(result => {
            switch (result.kind) {
                case 'opened':
                    this.finishAction(id, nls.localize('qaap/userMcp/signInOpened', 'Finish signing in on the page that opened.'), undefined, true);
                    break;
                case 'blocked':
                    this.finishAction(id, nls.localize('qaap/userMcp/signInBlocked', 'Your browser blocked the sign-in window.'), result.authorizationUrl, true);
                    break;
                case 'unavailable':
                    this.finishAction(id, undefined);
                    break;
                case 'connected':
                default:
                    this.finishAction(id, undefined);
                    break;
            }
        }, error => this.finishAction(id, this.messageOf(error)));
    }

    protected async runDisconnect(view: QaapUserMcpServerView, signOut: boolean): Promise<void> {
        await this.guarded(view.server.id, async () => {
            await this.options.service.client.disconnect(view.server.id, { signOut });
        });
    }

    protected async runRemove(view: QaapUserMcpServerView): Promise<void> {
        await this.guarded(view.server.id, async () => {
            await this.options.service.client.remove(view.server.id);
        });
    }

    protected async changePolicy(view: QaapUserMcpServerView, policy: QaapUserMcpPolicy): Promise<void> {
        if (policy === view.server.policy) {
            return;
        }
        await this.guarded(view.server.id, async () => {
            await this.options.service.client.update(view.server.id, { policy });
        });
    }

    protected async changeAttachMode(view: QaapUserMcpServerView, attachMode: QaapUserMcpAttachMode): Promise<void> {
        if (attachMode === this.attachModeOf(view)) {
            return;
        }
        await this.guarded(view.server.id, async () => {
            await this.options.service.client.update(view.server.id, { attachMode });
        });
    }

    protected async guarded(id: string, operation: () => Promise<void>): Promise<void> {
        this.notices.delete(id);
        this.busy.add(id);
        this.render();
        let problem: string | undefined;
        try {
            await operation();
        } catch (error) {
            problem = this.messageOf(error);
        }
        this.finishAction(id, problem);
    }

    protected finishAction(id: string, text: string | undefined, href?: string, signIn = false): void {
        this.busy.delete(id);
        if (text) {
            this.notices.set(id, { text, href, ...(signIn ? { signIn: true } : {}) });
        }
        this.render();
        void this.options.service.refresh();
    }

    // ---- add form --------------------------------------------------------------------------------------------

    protected toggleForm(open: boolean): void {
        if (open) {
            this.resetForm();
        }
        this.form.hidden = !open;
        this.addButton.setAttribute('aria-expanded', String(open));
        if (open) {
            this.nameInput.focus();
        } else {
            this.resetForm();
        }
    }

    /** Opens the form filled with a recommended server: name, address, region choice and the token header it takes. */
    protected openForm(entry: QaapRecommendedMcpEntry): void {
        this.toggleForm(true);
        const prefill = QaapRecommendedMcp.prefillOf(entry);
        this.prefilledEntry = entry;
        this.nameInput.value = prefill.name;
        this.urlInput.value = prefill.url;
        if (prefill.regions.length > 0) {
            this.regionSelect.replaceChildren(...prefill.regions.map(region => {
                const option = document.createElement('option');
                option.value = region.id;
                option.textContent = region.label;
                option.selected = region.id === prefill.regionId;
                return option;
            }));
            this.regionField.hidden = false;
        }
        if (prefill.tokenHeader) {
            this.prefilledHeaderName = prefill.tokenHeader.name;
            this.headerNameInput.value = prefill.tokenHeader.name;
            this.headerValueInput.placeholder = prefill.tokenHeader.placeholder;
            this.advanced.open = true;
        }
        this.formHint.textContent = prefill.auth === 'oauth'
            ? nls.localize('qaap/userMcp/hint/oauth', 'Signs in with OAuth: after adding it, press Connect.')
            : prefill.auth === 'none'
                ? nls.localize('qaap/userMcp/hint/none', 'No sign-in needed. An API key is optional.')
                : prefill.auth === 'token'
                    ? nls.localize('qaap/userMcp/hint/token', 'Paste an API token below, or leave it empty to try without one.')
                    : nls.localize('qaap/userMcp/hint/oauthOrToken', 'Sign in with OAuth after adding it, or paste a token below instead.');
        this.formHint.hidden = false;
        this.nameInput.focus();
    }

    protected resetForm(): void {
        this.form.reset();
        this.prefilledEntry = undefined;
        this.prefilledHeaderName = undefined;
        this.formHint.hidden = true;
        this.formHint.textContent = '';
        this.regionField.hidden = true;
        this.regionSelect.replaceChildren();
        this.headerValueInput.placeholder = 'Bearer …';
        this.advanced.open = false;
        this.formStatus.replaceChildren();
        this.pendingAllow = undefined;
        this.setAdding(false);
    }

    protected setAdding(adding: boolean): void {
        this.adding = adding;
        this.submitButton.disabled = adding;
    }

    /**
     * Validates the address, asks the backend to call it once and creates the server. A URL that needs a host
     * the egress proxy refuses turns the form into "Allow your workspace to reach <host>?"; confirming widens the
     * allowlist through the control plane and probes again.
     */
    protected async submitAdd(): Promise<void> {
        if (this.adding) {
            return;
        }
        const problem = this.validateForm();
        if (problem) {
            this.showFormStatus(problem, true);
            return;
        }
        const name = this.nameInput.value.trim();
        const url = new URL(this.urlInput.value.trim()).href;
        const headers = this.readHeaders();
        const fromRecommended = this.prefilledEntry !== undefined;
        if (this.reportDuplicate(name, url)) {
            return;
        }
        this.setAdding(true);
        this.showFormStatus(nls.localize('qaap/userMcp/form/checking', 'Checking the server…'), false);
        try {
            let probe = await this.options.service.client.probe(url);
            if (probe.kind === 'egress-blocked') {
                const allowed = await this.confirmAllow(probe.host, probe.advertised === true);
                if (!allowed) {
                    this.showFormStatus(nls.localize('qaap/userMcp/form/notAllowed', 'The server was not added: its host is not allowed.'), true);
                    return;
                }
                this.showFormStatus(nls.localize('qaap/userMcp/form/checking', 'Checking the server…'), false);
                probe = await this.options.service.client.probe(url);
            }
            const refusal = this.probeProblem(probe, !!headers);
            if (refusal) {
                this.showFormStatus(refusal, true);
                return;
            }
            // A 401 without credentials means OAuth, unless the person supplied an API key header.
            const oauth = probe.kind === 'oauth' && !headers;
            const created = await this.options.service.client.create({ name, url, ...(headers && { headers }), ...(oauth && { oauth: true }), policy: 'ask' });
            await this.options.service.refresh();
            this.toggleForm(false);
            if (fromRecommended) {
                this.setTab('installed');
            }
            this.notices.set(created.id, {
                text: oauth
                    ? nls.localize('qaap/userMcp/addedSignIn', 'Added. Connect to sign in.')
                    : nls.localize('qaap/userMcp/added', 'Added.'),
            });
            this.render();
        } catch (error) {
            this.showFormStatus(this.messageOf(error), true);
        } finally {
            this.setAdding(false);
        }
    }

    /**
     * A server that is already installed (the same address, or the recommended entry the form was opened from) is not
     * added twice: the form closes and the Installed tab shows the existing one. Returns whether it was a duplicate.
     */
    protected reportDuplicate(name: string, url: string): boolean {
        // The catalog entry only counts while the person is adding from its card, with one of its own addresses.
        const entry = this.prefilledEntry && QaapRecommendedMcp.addressesOf(this.prefilledEntry).includes(QaapRecommendedMcp.normalizeUrl(url) ?? '')
            ? this.prefilledEntry : undefined;
        const address = this.endpointKey(url);
        const sameEndpoint = (target: string | undefined): boolean => !!address && !!target && this.endpointKey(target) === address;
        const existing = (entry ? this.remoteMatches(entry) : []).concat(
            this.options.service.getViews().filter(view => sameEndpoint(view.server.target)));
        const first = existing[0];
        const localDuplicate = (entry ? this.localMatches(entry).length > 0 : false)
            || (this.options.localServers?.() ?? []).some(server => sameEndpoint(server.url));
        if (!first && !localDuplicate) {
            return false;
        }
        const text = nls.localize('qaap/userMcp/alreadyInstalled', '{0} is already installed.', entry?.name ?? first?.server.name ?? name);
        this.toggleForm(false);
        if (first) {
            this.notices.set(first.server.id, { text });
        }
        this.showInstalled(first?.server.id);
        this.announce(text);
        return true;
    }

    /**
     * The identity of an endpoint for the duplicate guard: scheme, host (lower case), port (the default one omitted), the
     * exact path (only one trailing slash trimmed) and the full query. Only the fragment is ignored. Stricter than
     * `QaapRecommendedMcp.normalizeUrl`, which is meant for loosely matching the catalog.
     */
    protected endpointKey(raw: string): string | undefined {
        try {
            const url = new URL(raw.trim());
            const path = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname === '/' ? '' : url.pathname;
            return `${url.protocol}//${url.host}${path}${url.search}`;
        } catch {
            return undefined;
        }
    }

    /** Asks "Allow your workspace to reach <host>?" inside the form; resolves with the answer (and widens the allowlist on yes). */
    protected confirmAllow(host: string, advertised: boolean): Promise<boolean> {
        return new Promise(resolve => {
            this.pendingAllow = { host };
            this.formStatus.replaceChildren();
            const text = document.createElement('p');
            text.className = 'qaap-user-mcp-prompt-text';
            text.textContent = nls.localize('qaap/userMcp/prompt/allowHost', 'Allow your workspace to reach {0}?', host);
            if (advertised) {
                // The server redirected the check to a host the person did not type.
                text.textContent += ` ${nls.localize('qaap/userMcp/prompt/allowRedirected',
                    'The server you entered redirected to this host; it is not the address you typed. Allowing it applies to your whole workspace, agents included.')}`;
            }
            const actions = document.createElement('div');
            actions.className = 'qaap-user-mcp-actions';
            const allow = document.createElement('button');
            allow.type = 'button';
            allow.className = 'theia-button main';
            allow.dataset.action = 'allow-host';
            allow.textContent = nls.localize('qaap/userMcp/prompt/allow', 'Allow and connect');
            const deny = document.createElement('button');
            deny.type = 'button';
            deny.className = 'theia-button secondary';
            deny.dataset.action = 'cancel';
            deny.textContent = nls.localizeByDefault('Cancel');
            const settle = (answer: boolean): void => {
                this.pendingAllow = undefined;
                this.formStatus.replaceChildren();
                resolve(answer);
            };
            allow.addEventListener('click', () => {
                allow.disabled = true;
                this.options.egress.add(host, 'user-mcp').then(() => settle(true), error => {
                    this.showFormStatus(this.messageOf(error), true);
                    resolve(false);
                });
            });
            deny.addEventListener('click', () => settle(false));
            actions.append(allow, deny);
            this.formStatus.className = 'qaap-user-mcp-form-status theia-mod-prompt';
            this.formStatus.append(text, actions);
        });
    }

    /**
     * `hasHeaders`: the person supplied explicit headers (an API key). The probe goes without credentials (they are
     * never sent anywhere before the server is stored), and a server that wants a key may answer that with a 403
     * as well as a 401. Then the check cannot tell more, and the server is added: the first Connect says whether
     * the key works.
     */
    protected probeProblem(probe: QaapUserMcpProbeResult, hasHeaders = false): AddProblem | undefined {
        switch (probe.kind) {
            case 'open':
            case 'oauth':
                return undefined;
            case 'unreachable':
                if (hasHeaders && probe.detail === 'http-403') {
                    return undefined;
                }
                return nls.localize('qaap/userMcp/form/unreachable', '{0} did not answer as an MCP server.', probe.host);
            case 'egress-blocked':
                return nls.localize('qaap/userMcp/form/stillBlocked', 'Your workspace still cannot reach {0}. Try again in a moment.', probe.host);
            case 'invalid-url':
                return nls.localize('qaap/userMcp/form/invalidUrl', 'Use the https:// address of a public server.');
            default:
                return nls.localize('qaap/userMcp/form/unreachable', '{0} did not answer as an MCP server.', '');
        }
    }

    /** The first reason the form cannot be submitted, or `undefined`. */
    protected validateForm(): AddProblem | undefined {
        if (!this.nameInput.value.trim()) {
            return nls.localize('qaap/userMcp/form/nameRequired', 'Give the server a name.');
        }
        const raw = this.urlInput.value.trim();
        let url: URL;
        try {
            url = new URL(raw);
        } catch {
            return nls.localize('qaap/userMcp/form/urlRequired', 'Enter the server URL, starting with https://');
        }
        if (url.protocol !== 'https:') {
            return nls.localize('qaap/userMcp/form/httpsOnly', 'Only https:// addresses are supported.');
        }
        if (url.username || url.password) {
            return nls.localize('qaap/userMcp/form/noCredentials', 'Remove the username and password from the URL; use the header fields instead.');
        }
        const headerName = this.effectiveHeaderName();
        const headerValue = this.headerValueInput.value;
        if ((headerName && !headerValue) || (!headerName && headerValue)) {
            return nls.localize('qaap/userMcp/form/headerPair', 'Enter both the header name and its value, or neither.');
        }
        if (headerName && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(headerName)) {
            return nls.localize('qaap/userMcp/form/headerName/invalid', 'The header name is not valid.');
        }
        return undefined;
    }

    protected readHeaders(): Record<string, string> | undefined {
        const name = this.effectiveHeaderName();
        return name ? { [name]: this.headerValueInput.value } : undefined;
    }

    /** The header name to send; a name that a recommended server offered but whose value was left empty means "no header". */
    protected effectiveHeaderName(): string {
        const name = this.headerNameInput.value.trim();
        return name && name === this.prefilledHeaderName && !this.headerValueInput.value ? '' : name;
    }

    protected showFormStatus(text: string, isError: boolean): void {
        this.formStatus.className = `qaap-user-mcp-form-status${isError ? ' theia-mod-error' : ''}`;
        this.formStatus.textContent = text;
    }

    protected messageOf(error: unknown): string {
        const message = error instanceof Error ? error.message.trim() : '';
        return message.slice(0, 240) || nls.localize('qaap/userMcp/error/action', 'That did not work. Try again.');
    }

    protected createInput(type: string, label: string, className: string): HTMLInputElement {
        const input = document.createElement('input');
        input.type = type;
        input.className = `theia-input ${className}`;
        input.setAttribute('aria-label', label);
        input.placeholder = label;
        return input;
    }

    protected fieldOf(input: HTMLInputElement): HTMLElement {
        const field = document.createElement('label');
        field.className = 'qaap-user-mcp-field';
        const text = document.createElement('span');
        text.className = 'qaap-user-mcp-field-label';
        text.textContent = input.getAttribute('aria-label') ?? '';
        field.append(text, input);
        return field;
    }
}
