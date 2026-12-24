// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import {
    fetchQaapGithubPullRequestDetail,
    searchQaapGithubPullRequests,
    startGithubOAuth,
    type QaapGithubPullRequestSearchRequest,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type {
    QaapGithubPullRequestSearchResponse,
    QaapGithubPullRequestStateFilter,
    QaapGithubPullRequestSummary,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    githubPullRequestSummaryKey,
    matchesGithubPullRequestStateFilter,
    mergeGithubPullRequestSummaries,
} from '@theia/qaap-adapters/lib/common/qaap-github-pull-request-search';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { QuickInputButtonLocation, type QuickInputButton, type QuickPick, type QuickPickItem } from '@theia/core/lib/common/quick-pick-service';
import { createAgentBrandIcon, resolveAgentBrand } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import { formatPullRequestDiffStat, hasPullRequestDiffStat } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-diff-stat';
import { HubEmptyStateDom } from './mobile-projects-hub-empty-state-dom';
import {
    indexMobileProjectsPullRequestHarnesses,
    resolveMobileProjectsPullRequestHarness,
    type MobileProjectsPullRequestHarnessIndex,
    type MobileProjectsPullRequestHarnessSummary,
} from './mobile-projects-pull-request-harness';

export type MobileProjectsPullRequestSidebarTab = 'all' | 'reviewing' | 'created';
export type MobileProjectsPullRequestSidebarState = QaapGithubPullRequestStateFilter;

export interface MobileProjectsPullRequestSidebarFilter {
    readonly state: MobileProjectsPullRequestSidebarState;
    readonly tab: MobileProjectsPullRequestSidebarTab;
    /** Signed-in GitHub login (compared case-insensitively). */
    readonly login?: string;
    readonly query?: string;
}

/** Applies state and text filters locally; API scopes Reviewing and Created, while Created is also checked against inbox entries. */
export function filterMobileProjectsSidebarPullRequests(
    pullRequests: readonly QaapGithubPullRequestSummary[],
    filter: MobileProjectsPullRequestSidebarFilter,
): QaapGithubPullRequestSummary[] {
    const query = filter.query?.trim().toLowerCase() ?? '';
    const login = filter.login?.trim().toLowerCase();
    return pullRequests
        .filter(pullRequest => {
            if (!matchesGithubPullRequestStateFilter(pullRequest, filter.state)) {
                return false;
            }
            if (filter.tab === 'created' && (!login || pullRequest.author.toLowerCase() !== login)) {
                return false;
            }
            if (!query) {
                return true;
            }
            return [
                pullRequest.title,
                pullRequest.author,
                pullRequest.branch,
                pullRequest.base,
                pullRequest.repo,
                pullRequest.owner,
                `${pullRequest.owner}/${pullRequest.repo}`,
                `#${pullRequest.number}`,
            ].some(value => value.toLowerCase().includes(query));
        })
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}

interface PullRequestSearchPickItem extends QuickPickItem {
    readonly pullRequest: QaapGithubPullRequestSummary;
}

interface PullRequestFilterPickItem extends QuickPickItem {
    readonly state: MobileProjectsPullRequestSidebarState;
}

/** Paged search results of one state chip. */
interface PullRequestSearchListState {
    items: QaapGithubPullRequestSummary[];
    /** Last page loaded; 0 while the first page is still loading. */
    page: number;
    hasMore: boolean;
    loading: boolean;
    loaded: boolean;
    error?: string;
    rateLimited?: boolean;
    /**
     * GitHub refused this search (expired or missing sign-in). Kept on the list, not only on the shared
     * `inboxGithubSignedIn`: the inbox refresh rewrites that flag (true after /auth/session, undefined with no
     * project repositories), which turned an expired session into "No pull requests yet" (Wajo, 28 Nov 2026).
     */
    signedOut?: boolean;
}

export interface MobileProjectsPullRequestsSidebarHost {
    inboxPullRequests: QaapGithubPullRequestSummary[];
    inboxPullRequestsLoading: boolean;
    inboxPullRequestsLoaded: boolean;
    inboxGithubSignedIn: boolean | undefined;
    inboxGithubLogin?: string;
    pullRequestDetail?: QaapGithubPullRequestSummary;
    quickInputService?: import('@theia/core/lib/common/quick-pick-service').QuickInputService;

    refreshInboxPullRequests(projects?: import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectEntry[], force?: boolean): Promise<void>;
    openPullRequestDetail(pullRequest: QaapGithubPullRequestSummary): void;
    /** Replaces the open detail with a hydrated copy when it is still the same pull request. */
    updatePullRequestDetail?(pullRequest: QaapGithubPullRequestSummary): void;
    /** Work Hub project repositories (`owner/name`) to include in the all-PRs search. */
    pullRequestRepoKeys?(): string[];
    /** Agent conversations; their task / linked pull requests attribute a row to the harness that made it. */
    readonly conversations?: { listAllSummaries(): readonly MobileProjectsPullRequestHarnessSummary[] };
    /** Test seams; default to the GitHub client. */
    searchPullRequests?(request: QaapGithubPullRequestSearchRequest): Promise<QaapGithubPullRequestSearchResponse>;
    fetchPullRequestDetail?(owner: string, repo: string, number: number): Promise<QaapGithubPullRequestSummary | undefined>;
}

const STATE_CHIPS: ReadonlyArray<readonly [MobileProjectsPullRequestSidebarState, string, string]> = [
    ['all', 'qaap/pullRequests/stateAll', 'All'],
    ['open', 'qaap/pullRequests/stateOpen', 'Open'],
    ['merged', 'qaap/pullRequests/stateMerged', 'Merged'],
    ['closed', 'qaap/pullRequests/stateClosed', 'Closed'],
];

/**
 * Renders the ChatGPT-like pull-request navigator that lives inside the sessions sidebar. It lists
 * every pull request of the user's repositories (open, merged and closed) from the paged GitHub
 * search endpoint, merged with the live inbox pull requests polled for Work Hub projects.
 */
export class MobileProjectsPullRequestsSidebarUi {

    protected activeTab: MobileProjectsPullRequestSidebarTab = 'all';
    protected searchQuery = '';
    protected stateFilter: MobileProjectsPullRequestSidebarState = 'all';
    protected readonly searchLists = new Map<string, PullRequestSearchListState>();
    protected searchQuickPick: QuickPick<PullRequestSearchPickItem> | undefined;
    protected searchQuickPickCleanup: Disposable = Disposable.NULL;
    protected filterQuickPick: QuickPick<PullRequestFilterPickItem> | undefined;
    protected filterQuickPickCleanup: Disposable = Disposable.NULL;
    protected searchQuickPickAnchor: HTMLElement | undefined;
    protected container: HTMLElement | undefined;
    protected results: HTMLElement | undefined;
    protected harnessIndex: MobileProjectsPullRequestHarnessIndex = new Map();

    constructor(protected readonly host: MobileProjectsPullRequestsSidebarHost) { }

    render(container: HTMLElement): void {
        // The results list is the scroller in this mode; a rebuild (inbox polling, search pages)
        // must not throw the user back to the top.
        const previousResultsScrollTop = this.results && container.contains(this.results) ? this.results.scrollTop : 0;
        this.container = container;
        container.replaceChildren();
        const root = document.createElement('div');
        root.className = 'theia-mobile-work-hub-pull-requests';

        const tabs = document.createElement('div');
        tabs.className = 'theia-mobile-work-hub-pull-requests-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', nls.localize('qaap/pullRequests/tabs', 'Pull request views'));
        for (const tab of [
            ['all', nls.localize('qaap/pullRequests/all', 'All')],
            ['reviewing', nls.localize('qaap/pullRequests/reviewing', 'Reviewing')],
            ['created', nls.localize('qaap/pullRequests/created', 'Created by you')],
        ] as const) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'theia-mobile-work-hub-pull-requests-tab';
            button.textContent = tab[1];
            button.dataset.view = tab[0];
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', String(this.activeTab === tab[0]));
            button.classList.toggle('theia-mod-active', this.activeTab === tab[0]);
            button.addEventListener('click', () => {
                this.setViewFilter(tab[0]);
            });
            tabs.append(button);
        }

        const chips = document.createElement('div');
        chips.className = 'theia-mobile-work-hub-pull-requests-state-chips';
        chips.setAttribute('role', 'group');
        chips.setAttribute('aria-label', nls.localize('qaap/pullRequests/stateFilter', 'Pull request state'));
        for (const [state, key, label] of STATE_CHIPS) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'theia-mobile-work-hub-pull-requests-state-chip';
            chip.dataset.state = state;
            chip.textContent = nls.localize(key, label);
            chip.setAttribute('aria-pressed', String(this.stateFilter === state));
            chip.classList.toggle('theia-mod-active', this.stateFilter === state);
            chip.addEventListener('click', () => this.setStateFilter(state));
            chips.append(chip);
        }

        const results = document.createElement('div');
        results.className = 'theia-mobile-work-hub-pull-requests-results';
        results.setAttribute('aria-live', 'polite');

        root.append(tabs, chips, results);
        container.append(root);
        this.results = results;
        this.ensureSearchLoaded();
        this.renderPullRequestResults(results);
        if (previousResultsScrollTop > 0) {
            results.scrollTop = previousResultsScrollTop;
        }
    }

    get currentStateFilter(): MobileProjectsPullRequestSidebarState {
        return this.stateFilter;
    }

    setStateFilter(state: MobileProjectsPullRequestSidebarState): void {
        if (this.stateFilter === state) {
            return;
        }
        this.stateFilter = state;
        this.rerender();
        if (this.searchQuickPick) {
            this.searchQuickPick.items = this.buildSearchPickItems();
        }
    }

    setViewFilter(view: MobileProjectsPullRequestSidebarTab): void {
        if (this.activeTab === view) {
            return;
        }
        this.activeTab = view;
        this.rerender();
        if (this.searchQuickPick) {
            this.searchQuickPick.items = this.buildSearchPickItems();
        }
    }

    /** Resets the search text and both chips so a "no matching" empty state can offer a way out. */
    protected clearFilters(): void {
        this.searchQuery = '';
        this.activeTab = 'all';
        this.stateFilter = 'all';
        this.rerender();
        if (this.searchQuickPick) {
            this.searchQuickPick.value = '';
            this.searchQuickPick.items = this.buildSearchPickItems();
        }
    }

    /** Re-runs the first search page of the active chip; `force` bypasses the backend cache. */
    reloadSearch(force = true): Promise<void> {
        if (!force) {
            const existing = this.searchLists.get(this.searchListKey(this.activeTab, this.stateFilter));
            if (existing?.loading && existing.page <= 1) {
                return Promise.resolve();
            }
        }
        return this.loadSearchPage(this.activeTab, this.stateFilter, 1, force);
    }

    loadMore(): Promise<void> {
        const list = this.searchLists.get(this.searchListKey(this.activeTab, this.stateFilter));
        if (!list || list.loading || !list.hasMore) {
            return Promise.resolve();
        }
        return this.loadSearchPage(this.activeTab, this.stateFilter, list.page + 1, false);
    }

    toggleSearchPopup(anchor: HTMLElement): void {
        if (this.searchQuickPick) {
            this.closeSearchPopup();
            return;
        }

        const quickInputService = this.host.quickInputService;
        if (!quickInputService) {
            return;
        }

        const quickPick = quickInputService.createQuickPick<PullRequestSearchPickItem>();
        const filterButton: QuickInputButton = {
            iconClass: 'codicon-filter',
            location: QuickInputButtonLocation.Inline,
            alwaysVisible: true,
            tooltip: nls.localize('qaap/pullRequests/filter', 'Filter pull requests'),
        };
        const refreshButton: QuickInputButton = {
            iconClass: 'codicon-refresh',
            location: QuickInputButtonLocation.Inline,
            alwaysVisible: true,
            tooltip: nls.localize('qaap/pullRequests/refresh', 'Refresh pull requests'),
        };

        this.searchQuickPick = quickPick;
        this.searchQuickPickAnchor = anchor;
        anchor.setAttribute('aria-expanded', 'true');
        quickPick.placeholder = nls.localize('qaap/pullRequests/search', 'Search pull requests');
        quickPick.value = this.searchQuery;
        quickPick.items = this.buildSearchPickItems();
        quickPick.buttons = [filterButton, refreshButton];
        quickPick.canSelectMany = false;
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;
        quickPick.ignoreFocusOut = true;

        this.searchQuickPickCleanup = new DisposableCollection(
            quickPick.onDidChangeValue(value => {
                this.searchQuery = value;
                this.renderPullRequestResults();
            }),
            quickPick.onDidAccept(() => {
                const selected = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
                if (selected) {
                    this.openPullRequest(selected.pullRequest);
                }
                this.closeSearchPopup();
            }),
            quickPick.onDidTriggerButton(button => {
                if (button === filterButton) {
                    this.openFilterQuickPick();
                } else if (button === refreshButton) {
                    this.refreshSearchQuickPick(quickPick);
                }
            }),
            quickPick.onDidHide(() => {
                if (!this.filterQuickPick) {
                    this.resetSearchQuickPick(quickPick);
                }
            }),
        );
        quickPick.show();
    }

    closeSearchPopup(): void {
        const quickPick = this.searchQuickPick;
        this.searchQuickPick = undefined;
        this.searchQuickPickAnchor?.setAttribute('aria-expanded', 'false');
        this.searchQuickPickAnchor = undefined;
        this.searchQuickPickCleanup.dispose();
        this.searchQuickPickCleanup = Disposable.NULL;
        this.closeFilterQuickPick();
        quickPick?.hide();
        quickPick?.dispose();
    }

    protected rerender(): void {
        if (this.container) {
            this.render(this.container);
        }
    }

    protected ensureSearchLoaded(): void {
        if (this.host.inboxGithubSignedIn === false) {
            return;
        }
        const list = this.searchLists.get(this.searchListKey(this.activeTab, this.stateFilter));
        if (!list || (!list.loaded && !list.loading && !list.error)) {
            void this.loadSearchPage(this.activeTab, this.stateFilter, 1, false);
        }
    }

    protected searchListKey(view: MobileProjectsPullRequestSidebarTab, state: MobileProjectsPullRequestSidebarState): string {
        return `${view}:${state}`;
    }

    protected async loadSearchPage(
        view: MobileProjectsPullRequestSidebarTab,
        state: MobileProjectsPullRequestSidebarState,
        page: number,
        force: boolean,
    ): Promise<void> {
        const key = this.searchListKey(view, state);
        const previous = this.searchLists.get(key);
        // A fresh object per request: a response is applied only while its list is still current,
        // so a refresh or a newer page request makes older in-flight responses harmless.
        const list: PullRequestSearchListState = {
            items: previous?.items ?? [],
            page: previous?.page ?? 0,
            hasMore: previous?.hasMore ?? false,
            loaded: previous?.loaded ?? false,
            rateLimited: previous?.rateLimited,
            loading: true,
        };
        this.searchLists.set(key, list);
        if (view === this.activeTab && state === this.stateFilter) {
            this.renderPullRequestResults();
        }
        const search = this.host.searchPullRequests?.bind(this.host) ?? searchQaapGithubPullRequests;
        try {
            const response = await search({
                state,
                view,
                page,
                repositories: this.host.pullRequestRepoKeys?.() ?? [],
                force,
            });
            if (this.searchLists.get(key) !== list) {
                return;
            }
            if (!response.signedIn) {
                this.host.inboxGithubSignedIn = false;
                list.signedOut = true;
                list.items = [];
                list.hasMore = false;
            } else {
                list.signedOut = undefined;
                list.items = page === 1
                    ? mergeGithubPullRequestSummaries(response.pullRequests)
                    : mergeGithubPullRequestSummaries(list.items, response.pullRequests);
                list.page = response.page;
                list.hasMore = response.hasMore;
                list.rateLimited = response.rateLimited;
            }
            list.error = undefined;
            list.loaded = true;
        } catch (err) {
            if (this.searchLists.get(key) !== list) {
                return;
            }
            list.error = QaapUserFacingErrors.toMessageAndLog(err);
        } finally {
            if (this.searchLists.get(key) === list) {
                list.loading = false;
                if (view === this.activeTab && state === this.stateFilter) {
                    this.renderPullRequestResults();
                    if (this.searchQuickPick) {
                        this.searchQuickPick.items = this.buildSearchPickItems();
                    }
                }
            }
        }
    }

    protected openPullRequest(pullRequest: QaapGithubPullRequestSummary): void {
        this.host.openPullRequestDetail(pullRequest);
        // Every summary (list or search) lacks the checks, reviews and timeline the detail shows: fetch them on open.
        void this.refreshPullRequest(pullRequest);
    }

    /**
     * A PR merged from the detail view: flip it to `merged` in every cached chip list, drop it from
     * `open`, and forget the `merged` list so its next visit fetches the fresh server results.
     */
    markPullRequestMerged(pullRequest: QaapGithubPullRequestSummary): void {
        const pullRequestKey = githubPullRequestSummaryKey(pullRequest);
        for (const [entryKey, list] of this.searchLists) {
            const state = entryKey.slice(entryKey.indexOf(':') + 1) as MobileProjectsPullRequestSidebarState;
            if (state === 'merged') {
                continue;
            }
            list.items = state === 'open'
                ? list.items.filter(item => githubPullRequestSummaryKey(item) !== pullRequestKey)
                : list.items.map(item => githubPullRequestSummaryKey(item) === pullRequestKey ? { ...item, state: 'merged' } : item);
        }
        for (const view of ['all', 'reviewing', 'created'] as const) {
            const key = this.searchListKey(view, 'merged');
            if (!this.searchLists.get(key)?.loading) {
                this.searchLists.delete(key);
            }
        }
        if (this.stateFilter === 'merged') {
            this.ensureSearchLoaded();
        }
        this.renderPullRequestResults();
    }

    /** Summaries lack checks, reviews and the timeline (search results also branches, stats and files); fetch them once the PR is opened. */
    async refreshPullRequest(pullRequest: QaapGithubPullRequestSummary): Promise<void> {
        const fetchDetail = this.host.fetchPullRequestDetail?.bind(this.host) ?? fetchQaapGithubPullRequestDetail;
        const full = await fetchDetail(pullRequest.owner, pullRequest.repo, pullRequest.number).catch(() => undefined);
        if (!full) {
            return;
        }
        const key = githubPullRequestSummaryKey(full);
        for (const list of this.searchLists.values()) {
            list.items = list.items.map(item => githubPullRequestSummaryKey(item) === key ? full : item);
        }
        const current = this.host.pullRequestDetail;
        if (current && githubPullRequestSummaryKey(current) === key) {
            this.host.updatePullRequestDetail?.(full);
        }
        this.renderPullRequestResults();
    }

    protected resetSearchQuickPick(quickPick: QuickPick<PullRequestSearchPickItem>): void {
        if (this.searchQuickPick !== quickPick) {
            return;
        }
        this.searchQuickPick = undefined;
        this.searchQuickPickAnchor?.setAttribute('aria-expanded', 'false');
        this.searchQuickPickAnchor = undefined;
        this.searchQuickPickCleanup.dispose();
        this.searchQuickPickCleanup = Disposable.NULL;
        quickPick.dispose();
    }

    protected openFilterQuickPick(): void {
        const quickInputService = this.host.quickInputService;
        const searchQuickPick = this.searchQuickPick;
        if (!quickInputService || !searchQuickPick || this.filterQuickPick) {
            return;
        }

        const filterQuickPick = quickInputService.createQuickPick<PullRequestFilterPickItem>();
        this.filterQuickPick = filterQuickPick;
        filterQuickPick.placeholder = nls.localize('qaap/pullRequests/filterPlaceholder', 'Filter pull requests');
        const filterItems: PullRequestFilterPickItem[] = STATE_CHIPS.map(([state, key, label]) => ({
            label: nls.localize(key, label),
            state,
        }));
        filterQuickPick.items = filterItems;
        const active = filterItems.find(item => item.state === this.stateFilter);
        if (active) {
            filterQuickPick.activeItems = [active];
        }
        filterQuickPick.canSelectMany = false;
        filterQuickPick.ignoreFocusOut = true;
        this.filterQuickPickCleanup = new DisposableCollection(
            filterQuickPick.onDidAccept(() => {
                const selected = filterQuickPick.selectedItems[0] ?? filterQuickPick.activeItems[0];
                if (selected) {
                    this.setStateFilter(selected.state);
                    searchQuickPick.items = this.buildSearchPickItems();
                }
                filterQuickPick.hide();
            }),
            filterQuickPick.onDidHide(() => {
                if (this.filterQuickPick !== filterQuickPick) {
                    return;
                }
                this.filterQuickPick = undefined;
                this.filterQuickPickCleanup.dispose();
                this.filterQuickPickCleanup = Disposable.NULL;
                filterQuickPick.dispose();
                if (this.searchQuickPick) {
                    this.searchQuickPick.show();
                    this.searchQuickPickAnchor?.setAttribute('aria-expanded', 'true');
                }
            }),
        );
        filterQuickPick.show();
    }

    protected closeFilterQuickPick(): void {
        const filterQuickPick = this.filterQuickPick;
        this.filterQuickPick = undefined;
        this.filterQuickPickCleanup.dispose();
        this.filterQuickPickCleanup = Disposable.NULL;
        filterQuickPick?.hide();
        filterQuickPick?.dispose();
    }

    protected refreshSearchQuickPick(quickPick: QuickPick<PullRequestSearchPickItem>): void {
        quickPick.busy = true;
        void Promise.all([this.host.refreshInboxPullRequests(undefined, true), this.reloadSearch(true)])
            .finally(() => {
                if (this.searchQuickPick === quickPick) {
                    quickPick.items = this.buildSearchPickItems();
                    quickPick.busy = false;
                }
            });
    }

    protected buildSearchPickItems(): PullRequestSearchPickItem[] {
        this.refreshHarnessIndex();
        return this.filteredPullRequests(false).map(pullRequest => ({
            label: pullRequest.title,
            description: `${pullRequest.owner}/${pullRequest.repo} · #${pullRequest.number}`,
            detail: [
                this.stateLabel(pullRequest),
                pullRequest.branch ? `${pullRequest.branch} → ${pullRequest.base}` : undefined,
                this.authorOrHarnessLabel(pullRequest),
                formatPullRequestDiffStat(pullRequest),
            ].filter(Boolean).join(' · '),
            iconClasses: ['codicon', this.statusIconClass(pullRequest)],
            pullRequest,
        }));
    }

    protected renderPullRequestResults(results = this.results): void {
        if (!results) {
            return;
        }
        const previousScrollTop = results.scrollTop;
        results.replaceChildren();
        const list = this.searchLists.get(this.searchListKey(this.activeTab, this.stateFilter));
        const pullRequests = this.filteredPullRequests();
        const searchLoading = list?.loading === true && !list.loaded;
        const inboxLoading = !this.host.inboxPullRequestsLoaded && this.host.inboxPullRequestsLoading;
        if (this.host.inboxGithubSignedIn === false || list?.signedOut === true) {
            results.append(this.createSignInState());
            return;
        }
        if (pullRequests.length === 0 && !list?.error && (searchLoading || (inboxLoading && !list?.loaded))) {
            results.append(HubEmptyStateDom.createSkeletonList(
                nls.localize('qaap/pullRequests/loading', 'Loading pull requests…'),
            ));
            return;
        }
        if (pullRequests.length === 0) {
            if (list?.error) {
                results.append(this.createErrorState(list.error));
                return;
            }
            // "No matching" + Clear filters only when a filter really hid something; with no pull request at all every
            // tab says the same "No pull requests yet" as the detail pane.
            const filtered = (this.searchQuery !== '' || this.activeTab !== 'all' || this.stateFilter !== 'all')
                && this.host.inboxPullRequests.length > 0;
            results.append(HubEmptyStateDom.createEmptyState({
                icon: 'codicon-git-pull-request',
                title: filtered
                    ? nls.localize('qaap/pullRequests/noResults', 'No matching pull requests')
                    : nls.localize('qaap/pullRequests/empty', 'No pull requests yet'),
                hint: filtered
                    ? nls.localize('qaap/pullRequests/noResultsBody', 'Try another title, branch, author, or filter.')
                    : nls.localize('qaap/pullRequests/emptyAllProjectsBody', 'Pull requests from your projects will appear here.'),
                action: filtered ? {
                    label: nls.localize('qaap/pullRequests/clearFilters', 'Clear filters'),
                    onClick: () => this.clearFilters(),
                } : undefined,
            }));
            const footer = this.createListFooter(list);
            if (footer) {
                results.append(footer);
            }
            return;
        }
        const listElement = document.createElement('div');
        listElement.className = 'theia-mobile-work-hub-pull-requests-list';
        this.refreshHarnessIndex();
        for (const pullRequest of pullRequests) {
            listElement.append(this.createPullRequestItem(pullRequest));
        }
        results.append(listElement);
        const footer = this.createListFooter(list);
        if (footer) {
            results.append(footer);
        }
        results.scrollTop = previousScrollTop;
    }

    protected createListFooter(list: PullRequestSearchListState | undefined): HTMLElement | undefined {
        if (!list) {
            return undefined;
        }
        const footer = document.createElement('div');
        footer.className = 'theia-mobile-work-hub-pull-requests-footer';
        if (list.rateLimited) {
            footer.append(this.createFooterNote(nls.localize('qaap/pullRequests/rateLimited', 'GitHub rate limit reached; showing cached results.')));
        }
        if (list.error) {
            const note = this.createFooterNote(list.error);
            note.classList.add('theia-mod-error');
            footer.append(note);
        }
        if (list.loading) {
            const loading = this.createFooterNote(nls.localize('qaap/pullRequests/loadingMore', 'Loading…'));
            const icon = document.createElement('span');
            icon.className = 'codicon codicon-loading codicon-modifier-spin';
            icon.setAttribute('aria-hidden', 'true');
            loading.prepend(icon);
            footer.append(loading);
        } else if (list.hasMore || list.error) {
            const retry = list.error !== undefined && !list.hasMore;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'theia-mobile-work-hub-pull-requests-load-more';
            button.textContent = retry
                ? nls.localize('qaap/pullRequests/retry', 'Retry')
                : nls.localize('qaap/pullRequests/loadMore', 'Load more');
            button.addEventListener('click', () => {
                void (retry ? this.reloadSearch(false) : this.loadMore());
            });
            footer.append(button);
        }
        return footer.childElementCount > 0 ? footer : undefined;
    }

    protected createFooterNote(text: string): HTMLElement {
        const note = document.createElement('span');
        note.className = 'theia-mobile-work-hub-pull-requests-footer-note';
        note.textContent = text;
        return note;
    }

    protected createErrorState(message: string): HTMLElement {
        const state = this.createStatus(
            'codicon-warning',
            nls.localize('qaap/pullRequests/errorTitle', 'Could not load pull requests'),
            message,
        );
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-work-hub-pull-requests-sign-in';
        button.textContent = nls.localize('qaap/pullRequests/retry', 'Retry');
        button.addEventListener('click', () => void this.reloadSearch(false));
        state.append(button);
        return state;
    }

    /** Search results of the active chip merged with the live inbox pull requests of Work Hub projects. */
    protected filteredPullRequests(includeSearchQuery = true): QaapGithubPullRequestSummary[] {
        const searched = this.searchLists.get(this.searchListKey(this.activeTab, this.stateFilter))?.items ?? [];
        return filterMobileProjectsSidebarPullRequests(
            mergeGithubPullRequestSummaries(
                searched,
                this.activeTab === 'reviewing' ? [] : this.host.inboxPullRequests,
            ),
            {
                state: this.stateFilter,
                tab: this.activeTab,
                login: this.host.inboxGithubLogin,
                query: includeSearchQuery ? this.searchQuery : '',
            },
        );
    }

    protected statusModifier(pullRequest: QaapGithubPullRequestSummary): string {
        if (pullRequest.state === 'merged') {
            return 'theia-mod-merged';
        }
        if (pullRequest.state === 'closed') {
            return 'theia-mod-closed';
        }
        return pullRequest.draft ? 'theia-mod-draft' : 'theia-mod-open';
    }

    protected statusIconClass(pullRequest: QaapGithubPullRequestSummary): string {
        if (pullRequest.state === 'merged') {
            return 'codicon-git-merge';
        }
        if (pullRequest.state === 'closed') {
            return 'codicon-git-pull-request-closed';
        }
        return pullRequest.draft ? 'codicon-git-pull-request-draft' : 'codicon-git-pull-request';
    }

    protected stateLabel(pullRequest: QaapGithubPullRequestSummary): string {
        if (pullRequest.state === 'merged') {
            return nls.localize('qaap/pullRequests/badgeMerged', 'Merged');
        }
        if (pullRequest.state === 'closed') {
            return nls.localize('qaap/pullRequests/badgeClosed', 'Closed');
        }
        return pullRequest.draft
            ? nls.localize('qaap/pullRequests/badgeDraft', 'Draft')
            : nls.localize('qaap/pullRequests/badgeOpen', 'Open');
    }

    /** Rebuilds the pull request → harness index from the conversations the Work Hub knows about. */
    protected refreshHarnessIndex(): void {
        let summaries: readonly MobileProjectsPullRequestHarnessSummary[] = [];
        try {
            summaries = this.host.conversations?.listAllSummaries() ?? [];
        } catch {
            summaries = [];
        }
        this.harnessIndex = indexMobileProjectsPullRequestHarnesses(summaries);
    }

    /** Harness that made this pull request through a Qaap task: its agent id and display name. */
    protected pullRequestHarness(pullRequest: QaapGithubPullRequestSummary): { readonly agentId: string; readonly label: string } | undefined {
        const agentId = resolveMobileProjectsPullRequestHarness(this.harnessIndex, {
            owner: pullRequest.owner,
            repo: pullRequest.repo,
            number: pullRequest.number,
            url: pullRequest.htmlUrl,
        });
        if (!agentId) {
            return undefined;
        }
        return { agentId, label: resolveAgentBrand(agentId)?.label ?? agentId };
    }

    protected madeByHarnessLabel(harnessLabel: string): string {
        return nls.localize('qaap/pullRequests/madeByHarness', 'Made by {0}', harnessLabel);
    }

    protected authorOrHarnessLabel(pullRequest: QaapGithubPullRequestSummary): string {
        const harness = this.pullRequestHarness(pullRequest);
        return harness ? this.madeByHarnessLabel(harness.label) : `@${pullRequest.author}`;
    }

    /** "Made by <harness>" preceded by the harness logo (or a generic agent glyph for unknown harnesses). */
    protected createHarnessAttribution(harness: { readonly agentId: string; readonly label: string }): HTMLElement {
        const attribution = document.createElement('span');
        attribution.className = 'theia-mobile-work-hub-pull-request-harness';
        attribution.dataset.agentId = harness.agentId;
        const icon = createAgentBrandIcon(harness.agentId, 'sm');
        if (icon) {
            attribution.append(icon);
        } else {
            const glyph = document.createElement('span');
            glyph.className = 'codicon codicon-hubot theia-mobile-work-hub-pull-request-harness-glyph';
            glyph.setAttribute('aria-hidden', 'true');
            attribution.append(glyph);
        }
        const text = document.createElement('span');
        text.className = 'theia-mobile-work-hub-pull-request-harness-label';
        text.textContent = this.madeByHarnessLabel(harness.label);
        attribution.append(text);
        return attribution;
    }

    protected createPullRequestItem(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'theia-mobile-work-hub-pull-request-item';
        const selectedPullRequest = this.host.pullRequestDetail;
        const selected = selectedPullRequest !== undefined
            && githubPullRequestSummaryKey(selectedPullRequest) === githubPullRequestSummaryKey(pullRequest);
        item.classList.toggle('theia-mod-selected', selected);
        if (selected) {
            item.setAttribute('aria-current', 'true');
        }
        item.addEventListener('click', () => this.openPullRequest(pullRequest));

        const status = document.createElement('span');
        status.className = 'theia-mobile-work-hub-pull-request-status';
        status.classList.add(this.statusModifier(pullRequest));
        const statusIcon = document.createElement('span');
        statusIcon.className = `codicon ${this.statusIconClass(pullRequest)}`;
        statusIcon.setAttribute('aria-hidden', 'true');
        status.append(statusIcon);

        const content = document.createElement('span');
        content.className = 'theia-mobile-work-hub-pull-request-content';
        const titleRow = document.createElement('span');
        titleRow.className = 'theia-mobile-work-hub-pull-request-title-row';
        const title = document.createElement('span');
        title.className = 'theia-mobile-work-hub-pull-request-title';
        title.textContent = pullRequest.title;
        const since = document.createElement('span');
        since.className = 'theia-mobile-work-hub-pull-request-since';
        since.textContent = this.formatRelativeTime(pullRequest.updatedAt);
        titleRow.append(title, since);

        const meta = document.createElement('span');
        meta.className = 'theia-mobile-work-hub-pull-request-meta';
        const repoName = document.createElement('span');
        repoName.className = 'theia-mobile-work-hub-pull-request-repo';
        repoName.textContent = `${pullRequest.owner}/${pullRequest.repo}`;
        meta.append(repoName);
        if (pullRequest.branch) {
            meta.append(document.createTextNode(` · ${pullRequest.branch} → ${pullRequest.base}`));
        }

        const statsRow = document.createElement('span');
        statsRow.className = 'theia-mobile-work-hub-pull-request-stats-row';
        const badge = document.createElement('span');
        badge.className = `theia-mobile-work-hub-pull-request-badge ${this.statusModifier(pullRequest)}`;
        badge.textContent = this.stateLabel(pullRequest);
        const stats = document.createElement('span');
        stats.className = 'theia-mobile-work-hub-pull-request-stats';
        const harness = this.pullRequestHarness(pullRequest);
        if (harness) {
            stats.classList.add('theia-mod-harness');
            stats.append(
                document.createTextNode(`${nls.localize('qaap/pullRequests/statsNumber', '#{0}', String(pullRequest.number))} · `),
                this.createHarnessAttribution(harness),
            );
            if (hasPullRequestDiffStat(pullRequest)) {
                stats.append(document.createTextNode(
                    ` · ${nls.localize('qaap/pullRequests/statsDiff', '+{0} -{1}', String(pullRequest.adds), String(pullRequest.dels))}`,
                ));
            }
        } else {
            stats.textContent = hasPullRequestDiffStat(pullRequest)
                ? nls.localize(
                    'qaap/pullRequests/stats',
                    '#{0} · @{1} · +{2} -{3}',
                    String(pullRequest.number),
                    pullRequest.author,
                    String(pullRequest.adds),
                    String(pullRequest.dels),
                )
                : nls.localize('qaap/pullRequests/statsShort', '#{0} · @{1}', String(pullRequest.number), pullRequest.author);
        }
        statsRow.append(badge, stats);
        const checks = this.createChecksMark(pullRequest);
        if (checks) {
            statsRow.append(checks);
        }
        content.append(titleRow, meta, statsRow);
        item.append(status, content);
        item.setAttribute('aria-label', harness
            ? nls.localize(
                'qaap/pullRequests/openWithStateMadeBy',
                'Open pull request {0} ({1}, {2}/{3}, made by {4})',
                pullRequest.title,
                this.stateLabel(pullRequest),
                pullRequest.owner,
                pullRequest.repo,
                harness.label,
            )
            : nls.localize(
                'qaap/pullRequests/openWithState',
                'Open pull request {0} ({1}, {2}/{3})',
                pullRequest.title,
                this.stateLabel(pullRequest),
                pullRequest.owner,
                pullRequest.repo,
            ));
        return item;
    }

    /** How the checks of an open pull request stand, once they are known. */
    protected createChecksMark(pullRequest: QaapGithubPullRequestSummary): HTMLElement | undefined {
        if (pullRequest.tests === 'unknown' || pullRequest.state === 'merged' || pullRequest.state === 'closed') {
            return undefined;
        }
        const mark = document.createElement('span');
        const [icon, label] = pullRequest.tests === 'pending' ? ['codicon-loading codicon-modifier-spin', nls.localize('qaap/pullRequests/checksPending', 'Checks in progress')]
            : pullRequest.tests === 'failing' ? ['codicon-error', nls.localize('qaap/pullRequests/checksFailing', 'Checks failing')]
                : ['codicon-pass', nls.localize('qaap/pullRequests/checksPassing', 'All checks passing')];
        mark.className = `theia-mobile-work-hub-pull-request-checks-mark theia-mod-${pullRequest.tests} codicon ${icon}`;
        mark.title = label;
        mark.setAttribute('role', 'img');
        mark.setAttribute('aria-label', label);
        return mark;
    }

    protected createStatus(iconClass: string, titleText: string, bodyText: string): HTMLElement {
        const status = document.createElement('div');
        status.className = 'theia-mobile-work-hub-pull-requests-status-state';
        const icon = document.createElement('span');
        icon.className = `codicon ${iconClass}`;
        icon.setAttribute('aria-hidden', 'true');
        const title = document.createElement('strong');
        title.textContent = titleText;
        const body = document.createElement('span');
        body.textContent = bodyText;
        status.append(icon, title, body);
        return status;
    }

    protected createSignInState(): HTMLElement {
        const state = this.createStatus(
            'codicon-github',
            nls.localize('qaap/pullRequests/signInTitle', 'Connect GitHub'),
            nls.localize('qaap/pullRequests/signInBody', 'Sign in with GitHub to see your pull requests.'),
        );
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-work-hub-pull-requests-sign-in';
        button.textContent = nls.localize('qaap/pullRequests/signIn', 'Sign in with GitHub');
        button.addEventListener('click', () => startGithubOAuth());
        state.append(button);
        return state;
    }

    protected formatRelativeTime(updatedAt: string): string {
        const timestamp = Date.parse(updatedAt);
        if (!Number.isFinite(timestamp)) {
            return '';
        }
        const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
        if (minutes < 1) {
            return nls.localize('qaap/pullRequests/justNow', 'now');
        }
        if (minutes < 60) {
            return nls.localize('qaap/pullRequests/minutesAgo', '{0}m', String(minutes));
        }
        const hours = Math.floor(minutes / 60);
        if (hours < 24) {
            return nls.localize('qaap/pullRequests/hoursAgo', '{0}h', String(hours));
        }
        const days = Math.floor(hours / 24);
        if (days < 365) {
            return nls.localize('qaap/pullRequests/daysAgo', '{0}d', String(days));
        }
        return nls.localize('qaap/pullRequests/yearsAgo', '{0}y', String(Math.floor(days / 365)));
    }
}
