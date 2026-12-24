// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { startGithubOAuth } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { HubEmptyStateDom } from './mobile-projects-hub-empty-state-dom';
import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapGithubIssueComment,
    QaapGithubIssueInvolvementFilter,
    QaapGithubIssueSort,
    QaapGithubIssueStateFilter,
    QaapGithubIssueSummary,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapWorkHubIssuesClient } from './qaap-work-hub-issues-client';

/** A GitHub-backed project available in the Work Hub. */
export interface QaapWorkHubIssuesProject {
    readonly label: string;
    /** GitHub `owner/name`. */
    readonly repoFullName: string;
    readonly cwd?: string;
}

export interface QaapWorkHubIssuesPageOptions {
    /** The Work Hub's center column (where the chat shows); the page covers it while open. */
    resolveHost(): HTMLElement | undefined;
    /** The conversation tabs' slot in the Work Hub header: the breadcrumb takes its place while the page is open. */
    resolveHeaderTabsSlot?(): HTMLElement | undefined;
    listProjects(): readonly QaapWorkHubIssuesProject[];
    onDidChangeVisibility?(visible: boolean): void;
    /** Closes Issues and opens a fresh chat on the issue's project with a prefilled prompt. */
    workOnIssue?(issue: QaapGithubIssueSummary, initialPrompt: string): void | Promise<void>;
    client?: QaapWorkHubIssuesClient;
    now?(): number;
    /** Test seam; the GitHub sign-in of the app by default. */
    startSignIn?(): void;
}

interface IssueViewPreset {
    readonly id: string;
    readonly label: string;
    readonly state: QaapGithubIssueStateFilter;
    readonly involvement: QaapGithubIssueInvolvementFilter;
    readonly sort: QaapGithubIssueSort;
}

type ActivePopoverKind = 'sort' | 'filters' | 'views' | 'source';

export const QAAP_WORK_HUB_ISSUES_HOST_CLASS = 'theia-mod-has-work-hub-issues';
/** On the Work Hub root while Issues is open: the chat composer steps aside (the header stays). */
export const QAAP_WORK_HUB_ISSUES_ACTIVE_CLASS = 'theia-mod-work-hub-issues-active';

const SEARCH_DEBOUNCE_MS = 260;

/**
 * Full-page GitHub Issues navigator shown in the Work Hub's center column, modeled after T3 Code's
 * Issues surface: unified search bar, Sort / Filters / Views / Project source controls, grouped
 * GitHub repository header, inline issue detail view, and one-click "Work on issue" chat handoff.
 */
export class QaapWorkHubIssuesPage {

    protected static readonly instances = new Set<QaapWorkHubIssuesPage>();

    /** Hides every open Issues page (when a chat, new task, Automations, Settings or Pull requests opens). */
    static hideAll(): void {
        for (const page of QaapWorkHubIssuesPage.instances) {
            page.hide();
        }
    }

    readonly node: HTMLElement;
    /** Breadcrumb shown in the Work Hub header, where the conversation tabs are, while the page is open. */
    readonly headerCrumbs: HTMLElement;
    protected readonly inner: HTMLElement;
    protected readonly client: QaapWorkHubIssuesClient;
    protected readonly now: () => number;

    protected visible = false;
    protected view: 'list' | 'detail' = 'list';
    protected loadState: 'loading' | 'ready' | 'error' = 'loading';
    protected loadError = '';
    protected signedIn = true;
    protected rateLimited = false;
    protected issues: QaapGithubIssueSummary[] = [];
    protected page = 1;
    protected hasMore = false;
    protected loadingMore = false;

    protected searchQuery = '';
    protected stateFilter: QaapGithubIssueStateFilter = 'open';
    protected involvementFilter: QaapGithubIssueInvolvementFilter = 'all';
    protected sortOrder: QaapGithubIssueSort = 'updated';
    protected labelFilter = '';
    /** `undefined` means "All" projects; otherwise a GitHub `owner/name`. */
    protected selectedRepo: string | undefined;

    protected selectedIssue: QaapGithubIssueSummary | undefined;
    protected detailComments: QaapGithubIssueComment[] = [];
    protected detailLoading = false;
    protected detailError = '';

    protected activePopover: ActivePopoverKind | undefined;
    protected popoverCleanup: (() => void) | undefined;
    protected searchDebounceTimer: number | undefined;
    protected loadToken = 0;
    protected detailToken = 0;

    constructor(protected readonly options: QaapWorkHubIssuesPageOptions) {
        this.client = options.client ?? new QaapWorkHubIssuesClient();
        this.now = options.now ?? Date.now;
        this.node = document.createElement('section');
        this.node.className = 'qaap-work-hub-issues';
        this.node.setAttribute('aria-label', nls.localize('qaap/issues/title', 'Issues'));
        this.node.hidden = true;
        this.node.addEventListener('keydown', this.onKeyDown);
        this.inner = document.createElement('div');
        this.inner.className = 'qaap-work-hub-issues-inner';
        this.node.append(this.inner);

        this.headerCrumbs = document.createElement('nav');
        this.headerCrumbs.className = 'qaap-work-hub-issues-header-crumbs';
        this.headerCrumbs.setAttribute('aria-label', nls.localize('qaap/issues/breadcrumb', 'Breadcrumb'));

        QaapWorkHubIssuesPage.instances.add(this);
    }

    isVisible(): boolean {
        return this.visible;
    }

    show(): void {
        const host = this.options.resolveHost();
        if (!host) {
            return;
        }
        if (this.node.parentElement !== host) {
            this.setHostClasses(false);
            host.append(this.node);
        }
        this.setHostClasses(true);
        const slot = this.options.resolveHeaderTabsSlot?.();
        if (slot && this.headerCrumbs.previousElementSibling !== slot) {
            slot.after(this.headerCrumbs);
        }
        const wasVisible = this.visible;
        this.visible = true;
        this.view = 'list';
        this.selectedIssue = undefined;
        this.detailComments = [];
        this.detailError = '';
        this.closePopover();
        this.node.hidden = false;
        this.render();
        this.node.scrollTop = 0;
        void this.reload();
        if (!wasVisible) {
            this.options.onDidChangeVisibility?.(true);
        }
    }

    hide(): void {
        if (!this.visible) {
            return;
        }
        this.visible = false;
        this.clearSearchDebounce();
        this.closePopover();
        this.node.hidden = true;
        this.setHostClasses(false);
        this.headerCrumbs.remove();
        this.view = 'list';
        this.selectedIssue = undefined;
        this.detailComments = [];
        this.options.onDidChangeVisibility?.(false);
    }

    dispose(): void {
        this.clearSearchDebounce();
        this.closePopover();
        QaapWorkHubIssuesPage.instances.delete(this);
        this.headerCrumbs.remove();
        this.node.removeEventListener('keydown', this.onKeyDown);
        this.node.remove();
    }

    protected setHostClasses(active: boolean): void {
        const host = this.node.parentElement;
        host?.classList.toggle(QAAP_WORK_HUB_ISSUES_HOST_CLASS, active);
        host?.closest('.theia-mobile-projects')?.classList.toggle(QAAP_WORK_HUB_ISSUES_ACTIVE_CLASS, active);
    }

    protected clearSearchDebounce(): void {
        if (this.searchDebounceTimer !== undefined) {
            window.clearTimeout(this.searchDebounceTimer);
            this.searchDebounceTimer = undefined;
        }
    }

    protected readonly onKeyDown = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') {
            return;
        }
        if (this.activePopover) {
            event.preventDefault();
            this.closePopover();
            return;
        }
        if (this.view === 'detail') {
            event.preventDefault();
            this.backToList();
        }
    };

    protected viewPresets(): readonly IssueViewPreset[] {
        return [
            {
                id: 'all-open',
                label: nls.localize('qaap/issues/viewAllOpen', 'All open'),
                state: 'open',
                involvement: 'all',
                sort: 'updated',
            },
            {
                id: 'assigned',
                label: nls.localize('qaap/issues/viewAssigned', 'Assigned to me'),
                state: 'open',
                involvement: 'assigned',
                sort: 'updated',
            },
            {
                id: 'created',
                label: nls.localize('qaap/issues/viewCreated', 'Created by me'),
                state: 'open',
                involvement: 'created',
                sort: 'newest',
            },
            {
                id: 'mentioned',
                label: nls.localize('qaap/issues/viewMentioned', 'Mentioned'),
                state: 'open',
                involvement: 'mentioned',
                sort: 'updated',
            },
            {
                id: 'recently-closed',
                label: nls.localize('qaap/issues/viewRecentlyClosed', 'Recently closed'),
                state: 'closed',
                involvement: 'all',
                sort: 'updated',
            },
        ];
    }

    protected activeViewPreset(): IssueViewPreset | undefined {
        return this.viewPresets().find(preset =>
            preset.state === this.stateFilter
            && preset.involvement === this.involvementFilter
            && preset.sort === this.sortOrder
            && !this.labelFilter.trim(),
        );
    }

    protected scopedRepositories(): string[] {
        const projects = this.options.listProjects();
        if (this.selectedRepo) {
            const exists = projects.some(project => project.repoFullName.toLowerCase() === this.selectedRepo!.toLowerCase());
            if (exists) {
                return [this.selectedRepo];
            }
            this.selectedRepo = undefined;
        }
        const seen = new Set<string>();
        const repos: string[] = [];
        for (const project of projects) {
            const key = project.repoFullName.toLowerCase();
            if (project.repoFullName && !seen.has(key)) {
                seen.add(key);
                repos.push(project.repoFullName);
            }
        }
        return repos;
    }

    async reload(options?: { readonly append?: boolean }): Promise<void> {
        const append = options?.append === true;
        const targetPage = append ? this.page + 1 : 1;
        const token = ++this.loadToken;
        if (append) {
            this.loadingMore = true;
        } else {
            this.loadState = 'loading';
            this.loadError = '';
            this.rateLimited = false;
        }
        this.syncRefreshSpinner();
        this.renderContentOnly();
        try {
            const response = await this.client.searchIssues({
                state: this.stateFilter,
                involvement: this.involvementFilter,
                sort: this.sortOrder,
                query: this.searchQuery,
                label: this.labelFilter,
                repositories: this.scopedRepositories(),
                page: targetPage,
            });
            if (token !== this.loadToken || !this.visible) {
                return;
            }
            this.signedIn = response.signedIn;
            this.rateLimited = response.rateLimited === true;
            this.page = response.page;
            this.hasMore = response.hasMore;
            this.issues = append ? this.mergeIssues(this.issues, response.issues) : response.issues;
            this.loadState = 'ready';
            this.loadError = response.error ?? '';
            this.loadingMore = false;
        } catch (err) {
            if (token !== this.loadToken || !this.visible) {
                return;
            }
            this.loadingMore = false;
            this.loadState = 'error';
            this.loadError = err instanceof Error ? err.message : nls.localize('qaap/issues/loadError', 'Could not load issues.');
        }
        this.syncRefreshSpinner();
        this.renderContentOnly();
    }

    protected syncRefreshSpinner(): void {
        const icon = this.inner.querySelector<HTMLElement>('.qaap-work-hub-issues-refresh-btn .codicon');
        icon?.classList.toggle('codicon-modifier-spin', this.loadState === 'loading');
    }

    protected mergeIssues(existing: readonly QaapGithubIssueSummary[], incoming: readonly QaapGithubIssueSummary[]): QaapGithubIssueSummary[] {
        const byKey = new Map<string, QaapGithubIssueSummary>();
        for (const item of existing) {
            byKey.set(`${item.owner}/${item.repo}#${item.number}`.toLowerCase(), item);
        }
        for (const item of incoming) {
            byKey.set(`${item.owner}/${item.repo}#${item.number}`.toLowerCase(), item);
        }
        return Array.from(byKey.values());
    }

    protected openIssueDetail(issue: QaapGithubIssueSummary): void {
        this.closePopover();
        this.view = 'detail';
        this.selectedIssue = issue;
        this.detailComments = [];
        this.detailError = '';
        this.detailLoading = true;
        this.render();
        this.node.scrollTop = 0;

        const token = ++this.detailToken;
        void this.client.getIssueDetail(issue.owner, issue.repo, issue.number)
            .then(detail => {
                if (token !== this.detailToken || !this.visible || this.view !== 'detail') {
                    return;
                }
                if (detail.issue) {
                    this.selectedIssue = detail.issue;
                }
                this.detailComments = detail.comments;
                this.detailLoading = false;
                this.render();
            })
            .catch(err => {
                if (token !== this.detailToken || !this.visible || this.view !== 'detail') {
                    return;
                }
                this.detailLoading = false;
                this.detailError = err instanceof Error ? err.message : nls.localize('qaap/issues/detailError', 'Could not load issue details.');
                this.render();
            });
    }

    protected backToList(): void {
        this.view = 'list';
        this.selectedIssue = undefined;
        this.detailComments = [];
        this.detailError = '';
        this.render();
    }

    protected triggerWorkOnIssue(issue: QaapGithubIssueSummary): void {
        const prompt = buildWorkOnIssuePrompt(issue);
        void this.options.workOnIssue?.(issue, prompt);
    }

    protected renderHeaderCrumbs(): void {
        this.headerCrumbs.replaceChildren();
        const title = nls.localize('qaap/issues/title', 'Issues');
        if (this.view === 'list' || !this.selectedIssue) {
            const current = document.createElement('span');
            current.className = 'qaap-work-hub-issues-crumb-current';
            current.textContent = title;
            this.headerCrumbs.append(current);
            return;
        }
        const rootBtn = document.createElement('button');
        rootBtn.type = 'button';
        rootBtn.className = 'qaap-work-hub-issues-crumb-link';
        rootBtn.textContent = title;
        rootBtn.addEventListener('click', () => this.backToList());
        const sep = document.createElement('span');
        sep.className = 'qaap-work-hub-issues-crumb-separator codicon codicon-chevron-right';
        sep.setAttribute('aria-hidden', 'true');
        const current = document.createElement('span');
        current.className = 'qaap-work-hub-issues-crumb-current';
        current.textContent = `${this.selectedIssue.owner}/${this.selectedIssue.repo} #${this.selectedIssue.number}`;
        this.headerCrumbs.append(rootBtn, sep, current);
    }

    protected render(): void {
        this.renderHeaderCrumbs();
        this.inner.replaceChildren();
        if (this.view === 'detail' && this.selectedIssue) {
            this.renderDetailView(this.selectedIssue);
            return;
        }
        this.renderToolbar();
        this.renderProviderHeader();
        const contentHost = document.createElement('div');
        contentHost.className = 'qaap-work-hub-issues-content';
        this.populateContentHost(contentHost);
        this.inner.append(contentHost);
    }

    protected renderContentOnly(): void {
        if (this.view !== 'list') {
            return;
        }
        const existing = this.inner.querySelector<HTMLElement>('.qaap-work-hub-issues-content');
        if (existing) {
            this.populateContentHost(existing);
        }
    }

    protected renderToolbar(): void {
        const bar = document.createElement('div');
        bar.className = 'qaap-work-hub-issues-toolbar';

        const searchWrap = document.createElement('label');
        searchWrap.className = 'qaap-work-hub-issues-search';
        const searchIcon = document.createElement('span');
        searchIcon.className = 'codicon codicon-search qaap-work-hub-issues-search-icon';
        searchIcon.setAttribute('aria-hidden', 'true');
        const searchInput = document.createElement('input');
        searchInput.type = 'search';
        searchInput.className = 'qaap-work-hub-issues-search-input';
        searchInput.placeholder = nls.localize('qaap/issues/searchPlaceholder', 'Search issues');
        searchInput.setAttribute('aria-label', nls.localize('qaap/issues/searchPlaceholder', 'Search issues'));
        searchInput.value = this.searchQuery;
        searchInput.addEventListener('input', () => {
            this.searchQuery = searchInput.value;
            this.clearSearchDebounce();
            this.searchDebounceTimer = window.setTimeout(() => {
                this.searchDebounceTimer = undefined;
                void this.reload();
            }, SEARCH_DEBOUNCE_MS);
        });
        searchInput.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                this.clearSearchDebounce();
                void this.reload();
            }
        });
        searchWrap.append(searchIcon, searchInput);
        bar.append(searchWrap);

        const sortBtn = this.createToolbarButton({
            className: 'qaap-work-hub-issues-sort-btn',
            iconClass: 'codicon codicon-arrow-swap',
            label: nls.localize('qaap/issues/sort', 'Sort'),
            active: this.sortOrder !== 'updated',
            onClick: anchor => this.togglePopover('sort', anchor),
        });

        const activeFilterCount = this.countActiveFilters();
        const filtersBtn = this.createToolbarButton({
            className: 'qaap-work-hub-issues-filters-btn',
            iconClass: 'codicon codicon-list-filter',
            label: activeFilterCount > 0
                ? nls.localize('qaap/issues/filtersWithCount', 'Filters ({0})', activeFilterCount)
                : nls.localize('qaap/issues/filters', 'Filters'),
            active: activeFilterCount > 0,
            onClick: anchor => this.togglePopover('filters', anchor),
        });

        const activePreset = this.activeViewPreset();
        const viewsBtn = this.createToolbarButton({
            className: 'qaap-work-hub-issues-views-btn',
            iconClass: 'codicon codicon-bookmark',
            label: activePreset && activePreset.id !== 'all-open'
                ? activePreset.label
                : nls.localize('qaap/issues/views', 'Views'),
            chevron: true,
            active: Boolean(activePreset && activePreset.id !== 'all-open'),
            onClick: anchor => this.togglePopover('views', anchor),
        });

        const sourceLabel = this.selectedRepo
            ? this.selectedRepo.split('/').pop() || this.selectedRepo
            : nls.localize('qaap/issues/sourceAll', 'All');
        const sourceBtn = this.createToolbarButton({
            className: 'qaap-work-hub-issues-source-btn',
            iconClass: 'codicon codicon-folder',
            label: sourceLabel,
            active: Boolean(this.selectedRepo),
            onClick: anchor => this.togglePopover('source', anchor),
        });

        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'qaap-work-hub-issues-tool-btn qaap-work-hub-issues-refresh-btn';
        refreshBtn.title = nls.localizeByDefault('Refresh');
        refreshBtn.setAttribute('aria-label', refreshBtn.title);
        const refreshIcon = document.createElement('span');
        refreshIcon.className = `codicon codicon-refresh${this.loadState === 'loading' ? ' codicon-modifier-spin' : ''}`;
        refreshIcon.setAttribute('aria-hidden', 'true');
        refreshBtn.append(refreshIcon);
        refreshBtn.addEventListener('click', () => {
            this.closePopover();
            void this.reload();
        });

        bar.append(sortBtn, filtersBtn, viewsBtn, sourceBtn, refreshBtn);
        this.inner.append(bar);
    }

    protected createToolbarButton(config: {
        readonly className: string;
        readonly iconClass: string;
        readonly label: string;
        readonly chevron?: boolean;
        readonly active?: boolean;
        readonly onClick: (anchor: HTMLButtonElement) => void;
    }): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `qaap-work-hub-issues-tool-btn ${config.className}${config.active ? ' theia-mod-active' : ''}`;
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');
        const icon = document.createElement('span');
        icon.className = `${config.iconClass} qaap-work-hub-issues-tool-icon`;
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'qaap-work-hub-issues-tool-label';
        text.textContent = config.label;
        btn.append(icon, text);
        if (config.chevron) {
            const caret = document.createElement('span');
            caret.className = 'codicon codicon-chevron-down qaap-work-hub-issues-tool-caret';
            caret.setAttribute('aria-hidden', 'true');
            btn.append(caret);
        }
        btn.addEventListener('click', event => {
            event.stopPropagation();
            config.onClick(btn);
        });
        return btn;
    }

    protected countActiveFilters(): number {
        let count = 0;
        if (this.stateFilter !== 'open') {
            count += 1;
        }
        if (this.involvementFilter !== 'all') {
            count += 1;
        }
        if (this.labelFilter.trim()) {
            count += 1;
        }
        return count;
    }

    protected renderProviderHeader(): void {
        const projects = this.scopedRepositories();
        const count = projects.length;
        const header = document.createElement('div');
        header.className = 'qaap-work-hub-issues-provider-head';

        const icon = document.createElement('span');
        icon.className = 'codicon codicon-github-inverted qaap-work-hub-issues-provider-icon';
        icon.setAttribute('aria-hidden', 'true');

        const name = document.createElement('span');
        name.className = 'qaap-work-hub-issues-provider-name';
        name.textContent = nls.localize('qaap/issues/providerGitHub', 'GitHub');

        const sep1 = document.createElement('span');
        sep1.className = 'qaap-work-hub-issues-provider-dot';
        sep1.textContent = '·';

        const host = document.createElement('span');
        host.className = 'qaap-work-hub-issues-provider-meta';
        host.textContent = 'github.com';

        const sep2 = document.createElement('span');
        sep2.className = 'qaap-work-hub-issues-provider-dot';
        sep2.textContent = '·';

        const scope = document.createElement('span');
        scope.className = 'qaap-work-hub-issues-provider-meta';
        if (this.selectedRepo) {
            scope.textContent = this.selectedRepo;
        } else if (count === 1) {
            scope.textContent = nls.localize('qaap/issues/oneProject', '1 project');
        } else {
            scope.textContent = nls.localize('qaap/issues/nProjects', '{0} projects', count);
        }

        header.append(icon, name, sep1, host, sep2, scope);
        this.inner.append(header);
    }

    protected populateContentHost(host: HTMLElement): void {
        host.replaceChildren();
        if (this.loadState === 'loading' && this.issues.length === 0) {
            const loading = document.createElement('p');
            loading.className = 'qaap-work-hub-issues-status';
            loading.textContent = nls.localize('qaap/issues/loading', 'Loading issues…');
            host.append(loading);
            return;
        }
        if (!this.signedIn) {
            host.append(HubEmptyStateDom.createEmptyState({
                icon: 'codicon-github',
                title: nls.localize('qaap/workHubAuxPanel/prConnect', 'Connect GitHub'),
                hint: nls.localize('qaap/issues/signInRequired', 'Sign in with GitHub to browse issues across your projects.'),
                action: { label: nls.localize('qaap/workHubAuxPanel/prConnectAction', 'Connect GitHub'), onClick: () => (this.options.startSignIn ?? startGithubOAuth)() },
            }));
            return;
        }
        if (this.loadState === 'error') {
            const errEl = document.createElement('div');
            errEl.className = 'qaap-work-hub-issues-status theia-mod-error';
            errEl.textContent = this.loadError || nls.localize('qaap/issues/loadError', 'Could not load issues.');
            host.append(errEl);
            return;
        }
        if (this.rateLimited && this.issues.length === 0) {
            const limited = document.createElement('p');
            limited.className = 'qaap-work-hub-issues-status';
            limited.textContent = this.loadError || nls.localize('qaap/issues/rateLimited', 'GitHub search rate limit reached. Try again in a minute.');
            host.append(limited);
            return;
        }
        if (this.issues.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'qaap-work-hub-issues-empty';
            empty.textContent = nls.localize('qaap/issues/empty', 'No issues under these filters.');
            host.append(empty);
            return;
        }

        const list = document.createElement('div');
        list.className = 'qaap-work-hub-issues-list';
        list.setAttribute('role', 'list');
        for (const issue of this.issues) {
            list.append(this.createIssueRow(issue));
        }
        host.append(list);

        if (this.hasMore) {
            const moreWrap = document.createElement('div');
            moreWrap.className = 'qaap-work-hub-issues-more';
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'qaap-work-hub-issues-more-btn';
            moreBtn.disabled = this.loadingMore;
            moreBtn.textContent = this.loadingMore
                ? nls.localize('qaap/issues/loadingMore', 'Loading…')
                : nls.localize('qaap/issues/loadMore', 'Load more');
            moreBtn.addEventListener('click', () => {
                void this.reload({ append: true });
            });
            moreWrap.append(moreBtn);
            host.append(moreWrap);
        }
    }

    protected createIssueRow(issue: QaapGithubIssueSummary): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-work-hub-issues-row';
        row.setAttribute('role', 'listitem');

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'qaap-work-hub-issues-row-main';
        mainBtn.addEventListener('click', () => this.openIssueDetail(issue));

        const stateIcon = document.createElement('span');
        stateIcon.className = issue.state === 'closed'
            ? 'codicon codicon-pass qaap-work-hub-issues-state-icon theia-mod-closed'
            : 'codicon codicon-issues qaap-work-hub-issues-state-icon theia-mod-open';
        stateIcon.setAttribute('aria-hidden', 'true');

        const body = document.createElement('div');
        body.className = 'qaap-work-hub-issues-row-body';

        const titleLine = document.createElement('div');
        titleLine.className = 'qaap-work-hub-issues-row-title-line';
        const title = document.createElement('span');
        title.className = 'qaap-work-hub-issues-row-title';
        title.textContent = issue.title;
        titleLine.append(title);

        if (issue.labels.length > 0) {
            const labelsWrap = document.createElement('span');
            labelsWrap.className = 'qaap-work-hub-issues-labels';
            for (const label of issue.labels.slice(0, 4)) {
                labelsWrap.append(this.createLabelBadge(label.name, label.color));
            }
            titleLine.append(labelsWrap);
        }

        const meta = document.createElement('div');
        meta.className = 'qaap-work-hub-issues-row-meta';
        const ref = `${issue.owner}/${issue.repo} #${issue.number}`;
        const updated = formatRelativeIssueTime(issue.updatedAt, this.now());
        meta.textContent = nls.localize('qaap/issues/rowMeta', '{0} · opened by {1} · updated {2}', ref, issue.author, updated);

        body.append(titleLine, meta);
        mainBtn.append(stateIcon, body);

        const right = document.createElement('div');
        right.className = 'qaap-work-hub-issues-row-actions';
        if (issue.comments > 0) {
            const comments = document.createElement('span');
            comments.className = 'qaap-work-hub-issues-comments-count';
            comments.title = nls.localize('qaap/issues/commentsCount', '{0} comments', issue.comments);
            const cIcon = document.createElement('span');
            cIcon.className = 'codicon codicon-comment';
            cIcon.setAttribute('aria-hidden', 'true');
            const cCount = document.createElement('span');
            cCount.textContent = String(issue.comments);
            comments.append(cIcon, cCount);
            right.append(comments);
        }
        if (this.options.workOnIssue) {
            const workBtn = document.createElement('button');
            workBtn.type = 'button';
            workBtn.className = 'qaap-work-hub-issues-work-btn';
            workBtn.textContent = nls.localize('qaap/issues/workOnIssue', 'Work on issue');
            workBtn.addEventListener('click', event => {
                event.stopPropagation();
                this.triggerWorkOnIssue(issue);
            });
            right.append(workBtn);
        }

        row.append(mainBtn, right);
        return row;
    }

    protected createLabelBadge(name: string, color?: string): HTMLElement {
        const badge = document.createElement('span');
        badge.className = 'qaap-work-hub-issues-label';
        badge.textContent = name;
        if (color && /^[0-9a-fA-F]{6}$/.test(color)) {
            badge.style.setProperty('--qaap-issue-label-color', `#${color}`);
        }
        return badge;
    }

    protected renderDetailView(issue: QaapGithubIssueSummary): void {
        const wrap = document.createElement('div');
        wrap.className = 'qaap-work-hub-issues-detail';

        const top = document.createElement('div');
        top.className = 'qaap-work-hub-issues-detail-top';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'qaap-work-hub-issues-tool-btn';
        const backIcon = document.createElement('span');
        backIcon.className = 'codicon codicon-arrow-left';
        backIcon.setAttribute('aria-hidden', 'true');
        const backText = document.createElement('span');
        backText.textContent = nls.localize('qaap/issues/backToIssues', 'Back to issues');
        backBtn.append(backIcon, backText);
        backBtn.addEventListener('click', () => this.backToList());

        const actions = document.createElement('div');
        actions.className = 'qaap-work-hub-issues-detail-actions';

        if (issue.htmlUrl) {
            const extLink = document.createElement('a');
            extLink.className = 'qaap-work-hub-issues-tool-btn';
            extLink.href = issue.htmlUrl;
            extLink.target = '_blank';
            extLink.rel = 'noopener noreferrer';
            const extIcon = document.createElement('span');
            extIcon.className = 'codicon codicon-link-external';
            extIcon.setAttribute('aria-hidden', 'true');
            const extText = document.createElement('span');
            extText.textContent = nls.localize('qaap/issues/openOnGitHub', 'Open on GitHub');
            extLink.append(extIcon, extText);
            actions.append(extLink);
        }

        if (this.options.workOnIssue) {
            const workBtn = document.createElement('button');
            workBtn.type = 'button';
            workBtn.className = 'qaap-work-hub-issues-primary-btn';
            workBtn.textContent = nls.localize('qaap/issues/workOnIssue', 'Work on issue');
            workBtn.addEventListener('click', () => this.triggerWorkOnIssue(issue));
            actions.append(workBtn);
        }

        top.append(backBtn, actions);

        const heading = document.createElement('h1');
        heading.className = 'qaap-work-hub-issues-detail-title';
        heading.textContent = issue.title;
        const numberSpan = document.createElement('span');
        numberSpan.className = 'qaap-work-hub-issues-detail-number';
        numberSpan.textContent = ` #${issue.number}`;
        heading.append(numberSpan);

        const metaRow = document.createElement('div');
        metaRow.className = 'qaap-work-hub-issues-detail-meta';
        const statePill = document.createElement('span');
        statePill.className = `qaap-work-hub-issues-state-pill ${issue.state === 'closed' ? 'theia-mod-closed' : 'theia-mod-open'}`;
        statePill.textContent = issue.state === 'closed'
            ? nls.localize('qaap/issues/stateClosed', 'Closed')
            : nls.localize('qaap/issues/stateOpen', 'Open');
        const metaText = document.createElement('span');
        metaText.textContent = nls.localize(
            'qaap/issues/detailMeta',
            '{0}/{1} · opened by {2} · updated {3}',
            issue.owner,
            issue.repo,
            issue.author,
            formatRelativeIssueTime(issue.updatedAt, this.now()),
        );
        metaRow.append(statePill, metaText);

        wrap.append(top, heading, metaRow);

        if (issue.labels.length > 0) {
            const labelsRow = document.createElement('div');
            labelsRow.className = 'qaap-work-hub-issues-detail-labels';
            for (const label of issue.labels) {
                labelsRow.append(this.createLabelBadge(label.name, label.color));
            }
            wrap.append(labelsRow);
        }

        const bodyCard = document.createElement('div');
        bodyCard.className = 'qaap-work-hub-issues-detail-body';
        bodyCard.textContent = issue.body?.trim()
            || nls.localize('qaap/issues/noDescription', 'No description provided.');
        wrap.append(bodyCard);

        if (this.detailLoading) {
            const loading = document.createElement('p');
            loading.className = 'qaap-work-hub-issues-status';
            loading.textContent = nls.localize('qaap/issues/loadingComments', 'Loading comments…');
            wrap.append(loading);
        } else if (this.detailError) {
            const err = document.createElement('p');
            err.className = 'qaap-work-hub-issues-status theia-mod-error';
            err.textContent = this.detailError;
            wrap.append(err);
        } else if (this.detailComments.length > 0) {
            const commentsHeading = document.createElement('h2');
            commentsHeading.className = 'qaap-work-hub-issues-comments-heading';
            commentsHeading.textContent = nls.localize('qaap/issues/commentsHeading', 'Comments ({0})', this.detailComments.length);
            wrap.append(commentsHeading);

            for (const comment of this.detailComments) {
                const card = document.createElement('article');
                card.className = 'qaap-work-hub-issues-comment';
                const cHead = document.createElement('div');
                cHead.className = 'qaap-work-hub-issues-comment-head';
                cHead.textContent = `${comment.author} · ${formatRelativeIssueTime(comment.createdAt, this.now())}`;
                const cBody = document.createElement('div');
                cBody.className = 'qaap-work-hub-issues-comment-body';
                cBody.textContent = comment.body;
                card.append(cHead, cBody);
                wrap.append(card);
            }
        }

        this.inner.append(wrap);
    }

    protected togglePopover(kind: ActivePopoverKind, anchor: HTMLButtonElement): void {
        if (this.activePopover === kind) {
            this.closePopover();
            return;
        }
        this.closePopover();
        this.activePopover = kind;
        anchor.setAttribute('aria-expanded', 'true');

        const popover = document.createElement('div');
        popover.className = 'qaap-work-hub-issues-popover';
        popover.setAttribute('role', 'menu');

        if (kind === 'sort') {
            this.populateSortPopover(popover);
        } else if (kind === 'filters') {
            this.populateFiltersPopover(popover);
        } else if (kind === 'views') {
            this.populateViewsPopover(popover);
        } else {
            this.populateSourcePopover(popover);
        }

        const doc = this.node.ownerDocument;
        doc.body.append(popover);
        this.positionPopover(popover, anchor);

        const onOutsidePointer = (event: MouseEvent): void => {
            const target = event.target as Node | null;
            if (!target || popover.contains(target) || anchor.contains(target)) {
                return;
            }
            this.closePopover();
        };
        const onWindowResize = (): void => this.closePopover();
        doc.addEventListener('mousedown', onOutsidePointer, true);
        window.addEventListener('resize', onWindowResize);
        this.popoverCleanup = () => {
            anchor.setAttribute('aria-expanded', 'false');
            doc.removeEventListener('mousedown', onOutsidePointer, true);
            window.removeEventListener('resize', onWindowResize);
            popover.remove();
        };
    }

    protected closePopover(): void {
        this.activePopover = undefined;
        this.popoverCleanup?.();
        this.popoverCleanup = undefined;
    }

    protected positionPopover(popover: HTMLElement, anchor: HTMLElement): void {
        const rect = anchor.getBoundingClientRect();
        const popRect = popover.getBoundingClientRect();
        const width = popRect.width || 210;
        const margin = 8;
        const left = Math.max(margin, Math.min(window.innerWidth - width - margin, rect.right - width));
        const top = Math.min(window.innerHeight - (popRect.height || 180) - margin, rect.bottom + 6);
        popover.style.left = `${Math.round(left)}px`;
        popover.style.top = `${Math.round(Math.max(margin, top))}px`;
    }

    protected populateSortPopover(popover: HTMLElement): void {
        const items: ReadonlyArray<{ readonly value: QaapGithubIssueSort; readonly label: string }> = [
            { value: 'updated', label: nls.localize('qaap/issues/sortUpdated', 'Recently updated') },
            { value: 'newest', label: nls.localize('qaap/issues/sortNewest', 'Newest') },
            { value: 'oldest', label: nls.localize('qaap/issues/sortOldest', 'Oldest') },
            { value: 'comments', label: nls.localize('qaap/issues/sortComments', 'Most commented') },
        ];
        for (const item of items) {
            popover.append(this.createPopoverOption(item.label, this.sortOrder === item.value, () => {
                this.sortOrder = item.value;
                this.closePopover();
                this.render();
                void this.reload();
            }));
        }
    }

    protected populateViewsPopover(popover: HTMLElement): void {
        const active = this.activeViewPreset()?.id;
        for (const preset of this.viewPresets()) {
            popover.append(this.createPopoverOption(preset.label, active === preset.id, () => {
                this.stateFilter = preset.state;
                this.involvementFilter = preset.involvement;
                this.sortOrder = preset.sort;
                this.labelFilter = '';
                this.closePopover();
                this.render();
                void this.reload();
            }));
        }
    }

    protected populateSourcePopover(popover: HTMLElement): void {
        const projects = this.options.listProjects();
        popover.append(this.createPopoverOption(
            nls.localize('qaap/issues/sourceAllProjects', 'All projects'),
            this.selectedRepo === undefined,
            () => {
                this.selectedRepo = undefined;
                this.closePopover();
                this.render();
                void this.reload();
            },
        ));
        if (projects.length > 0) {
            const sep = document.createElement('div');
            sep.className = 'qaap-work-hub-issues-popover-sep';
            popover.append(sep);
            for (const project of projects) {
                popover.append(this.createPopoverOption(
                    project.repoFullName,
                    this.selectedRepo?.toLowerCase() === project.repoFullName.toLowerCase(),
                    () => {
                        this.selectedRepo = project.repoFullName;
                        this.closePopover();
                        this.render();
                        void this.reload();
                    },
                ));
            }
        }
    }

    protected populateFiltersPopover(popover: HTMLElement): void {
        popover.classList.add('theia-mod-wide');

        const stateLabel = document.createElement('div');
        stateLabel.className = 'qaap-work-hub-issues-popover-section';
        stateLabel.textContent = nls.localize('qaap/issues/filterState', 'State');
        popover.append(stateLabel);

        const states: ReadonlyArray<{ readonly value: QaapGithubIssueStateFilter; readonly label: string }> = [
            { value: 'open', label: nls.localize('qaap/issues/stateOpen', 'Open') },
            { value: 'closed', label: nls.localize('qaap/issues/stateClosed', 'Closed') },
            { value: 'all', label: nls.localize('qaap/issues/stateAll', 'All') },
        ];
        for (const entry of states) {
            popover.append(this.createPopoverOption(entry.label, this.stateFilter === entry.value, () => {
                this.stateFilter = entry.value;
                this.closePopover();
                this.render();
                void this.reload();
            }));
        }

        const sep = document.createElement('div');
        sep.className = 'qaap-work-hub-issues-popover-sep';
        popover.append(sep);

        const involvementLabel = document.createElement('div');
        involvementLabel.className = 'qaap-work-hub-issues-popover-section';
        involvementLabel.textContent = nls.localize('qaap/issues/filterInvolvement', 'Involvement');
        popover.append(involvementLabel);

        const involvements: ReadonlyArray<{ readonly value: QaapGithubIssueInvolvementFilter; readonly label: string }> = [
            { value: 'all', label: nls.localize('qaap/issues/involvementAll', 'Anyone') },
            { value: 'assigned', label: nls.localize('qaap/issues/involvementAssigned', 'Assigned to me') },
            { value: 'created', label: nls.localize('qaap/issues/involvementCreated', 'Created by me') },
            { value: 'mentioned', label: nls.localize('qaap/issues/involvementMentioned', 'Mentioning me') },
        ];
        for (const entry of involvements) {
            popover.append(this.createPopoverOption(entry.label, this.involvementFilter === entry.value, () => {
                this.involvementFilter = entry.value;
                this.closePopover();
                this.render();
                void this.reload();
            }));
        }

        if (this.countActiveFilters() > 0) {
            const resetSep = document.createElement('div');
            resetSep.className = 'qaap-work-hub-issues-popover-sep';
            popover.append(resetSep);
            popover.append(this.createPopoverOption(
                nls.localize('qaap/issues/resetFilters', 'Reset filters'),
                false,
                () => {
                    this.stateFilter = 'open';
                    this.involvementFilter = 'all';
                    this.labelFilter = '';
                    this.closePopover();
                    this.render();
                    void this.reload();
                },
            ));
        }
    }

    protected createPopoverOption(label: string, selected: boolean, onSelect: () => void): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `qaap-work-hub-issues-popover-item${selected ? ' theia-mod-selected' : ''}`;
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', String(selected));

        const check = document.createElement('span');
        check.className = selected
            ? 'codicon codicon-check qaap-work-hub-issues-popover-check'
            : 'qaap-work-hub-issues-popover-check';
        check.setAttribute('aria-hidden', 'true');

        const text = document.createElement('span');
        text.className = 'qaap-work-hub-issues-popover-label';
        text.textContent = label;

        btn.append(check, text);
        btn.addEventListener('click', onSelect);
        return btn;
    }
}

export function buildWorkOnIssuePrompt(issue: Pick<QaapGithubIssueSummary, 'owner' | 'repo' | 'number' | 'title' | 'htmlUrl' | 'body'>): string {
    const header = nls.localize(
        'qaap/issues/workOnIssuePrompt',
        'Work on GitHub issue {0}/{1}#{2}: {3}',
        issue.owner,
        issue.repo,
        issue.number,
        issue.title,
    );
    const parts = [header];
    if (issue.htmlUrl) {
        parts.push(nls.localize('qaap/issues/workOnIssueUrl', 'URL: {0}', issue.htmlUrl));
    }
    const body = issue.body?.trim();
    if (body) {
        const excerpt = body.length > 1200 ? `${body.slice(0, 1200).trim()}…` : body;
        parts.push('', excerpt);
    }
    return parts.join('\n');
}

export function formatRelativeIssueTime(isoDate: string, nowMs = Date.now()): string {
    const parsed = Date.parse(isoDate);
    if (!Number.isFinite(parsed)) {
        return isoDate;
    }
    const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
    if (diffSec < 60) {
        return nls.localize('qaap/issues/justNow', 'just now');
    }
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) {
        return nls.localize('qaap/issues/minutesAgo', '{0}m ago', diffMin);
    }
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) {
        return nls.localize('qaap/issues/hoursAgo', '{0}h ago', diffHr);
    }
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) {
        return nls.localize('qaap/issues/daysAgo', '{0}d ago', diffDay);
    }
    return new Date(parsed).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
