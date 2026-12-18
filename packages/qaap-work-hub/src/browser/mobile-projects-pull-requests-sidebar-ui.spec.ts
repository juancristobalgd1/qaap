// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import type { QuickInputButton, QuickInputService, QuickPick, QuickPickItem } from '@theia/core/lib/common/quick-pick-service';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapGithubPullRequestSearchRequest } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type {
    QaapGithubPullRequestSearchResponse,
    QaapGithubPullRequestSummary,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    filterMobileProjectsSidebarPullRequests,
    MobileProjectsPullRequestsSidebarUi,
    type MobileProjectsPullRequestsSidebarHost,
} from './mobile-projects-pull-requests-sidebar-ui';

disableImportJSDOM();

function createTestQuickPick(): {
    quickPick: QuickPick<QuickPickItem>;
    triggerButton(button: QuickInputButton): void;
    shown(): boolean;
} {
    const onDidAccept = new Emitter<{ inBackground: boolean } | undefined>();
    const onDidChangeValue = new Emitter<string>();
    const onDidTriggerButton = new Emitter<QuickInputButton>();
    const onDidTriggerItemButton = new Emitter<never>();
    const onDidChangeActive = new Emitter<QuickPickItem[]>();
    const onDidChangeSelection = new Emitter<QuickPickItem[]>();
    const onDidHide = new Emitter<{ reason: number }>();
    let visible = false;
    const quickPick = {
        value: '',
        placeholder: undefined,
        items: [] as QuickPickItem[],
        activeItems: [] as QuickPickItem[],
        selectedItems: [] as QuickPickItem[],
        canSelectMany: false,
        matchOnDescription: false,
        matchOnDetail: false,
        keepScrollPosition: false,
        buttons: [] as QuickInputButton[],
        title: undefined,
        description: undefined,
        step: undefined,
        totalSteps: undefined,
        enabled: true,
        busy: false,
        ignoreFocusOut: false,
        onDidAccept: onDidAccept.event,
        onDidChangeValue: onDidChangeValue.event,
        onDidTriggerButton: onDidTriggerButton.event,
        onDidTriggerItemButton: onDidTriggerItemButton.event,
        onDidChangeActive: onDidChangeActive.event,
        onDidChangeSelection: onDidChangeSelection.event,
        onDidHide: onDidHide.event,
        onDispose: new Emitter<void>().event,
        show: () => { visible = true; },
        hide: () => {
            visible = false;
            onDidHide.fire({ reason: 3 });
        },
        dispose: () => { visible = false; },
    } as unknown as QuickPick<QuickPickItem>;
    return {
        quickPick,
        triggerButton: button => onDidTriggerButton.fire(button),
        shown: () => visible,
    };
}

describe('mobile-projects-pull-requests-sidebar-ui', () => {

    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    beforeEach(() => {
        document.body.replaceChildren();
    });

    it('keeps search controls out of the sidebar until the header button opens them', () => {
        let refreshCalls = 0;
        const searchPick = createTestQuickPick();
        const host: MobileProjectsPullRequestsSidebarHost = {
            inboxPullRequests: [],
            inboxPullRequestsLoading: false,
            inboxPullRequestsLoaded: true,
            inboxGithubSignedIn: true,
            quickInputService: {
                createQuickPick: () => searchPick.quickPick,
            } as unknown as QuickInputService,
            refreshInboxPullRequests: async (_projects?: MobileProjectEntry[], _force?: boolean) => {
                refreshCalls++;
            },
            openPullRequestDetail: () => undefined,
            searchPullRequests: async request => ({ pullRequests: [], page: request.page ?? 1, hasMore: false, signedIn: true }),
        };
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        const anchor = document.createElement('button');
        document.body.append(container, anchor);

        ui.render(container);

        expect(container.querySelector('.theia-mobile-work-hub-pull-requests-search-row')).to.equal(null);
        expect(container.querySelector('.theia-mobile-work-hub-pull-requests-tabs')).to.not.equal(null);

        ui.toggleSearchPopup(anchor);

        expect(searchPick.shown()).to.equal(true);
        expect(searchPick.quickPick.placeholder).to.equal('Search pull requests');
        expect(searchPick.quickPick.buttons).to.have.length(2);
        searchPick.triggerButton(searchPick.quickPick.buttons[1]);
        expect(refreshCalls).to.equal(1);
        expect(anchor.getAttribute('aria-expanded')).to.equal('true');

        ui.closeSearchPopup();
        expect(searchPick.shown()).to.equal(false);
        expect(anchor.getAttribute('aria-expanded')).to.equal('false');
    });

    function pullRequest(overrides: Partial<QaapGithubPullRequestSummary> & Pick<QaapGithubPullRequestSummary, 'number'>): QaapGithubPullRequestSummary {
        return {
            owner: 'acme',
            repo: 'app',
            title: `PR ${overrides.number}`,
            branch: '',
            base: '',
            author: 'octo',
            files: 0,
            adds: 0,
            dels: 0,
            tests: 'unknown',
            state: 'open',
            htmlUrl: `https://github.com/acme/app/pull/${overrides.number}`,
            filesPreview: [],
            updatedAt: new Date(Date.UTC(2026, 0, overrides.number)).toISOString(),
            partial: true,
            ...overrides,
        };
    }

    async function flush(): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    function createSearchHost(
        respond: (request: QaapGithubPullRequestSearchRequest) => QaapGithubPullRequestSearchResponse,
    ): { host: MobileProjectsPullRequestsSidebarHost; requests: QaapGithubPullRequestSearchRequest[]; opened: QaapGithubPullRequestSummary[] } {
        const requests: QaapGithubPullRequestSearchRequest[] = [];
        const opened: QaapGithubPullRequestSummary[] = [];
        const host: MobileProjectsPullRequestsSidebarHost = {
            inboxPullRequests: [],
            inboxPullRequestsLoading: false,
            inboxPullRequestsLoaded: true,
            inboxGithubSignedIn: true,
            inboxGithubLogin: 'octo',
            refreshInboxPullRequests: async () => undefined,
            openPullRequestDetail: pr => {
                opened.push(pr);
                host.pullRequestDetail = pr;
            },
            pullRequestRepoKeys: () => ['other/lib'],
            searchPullRequests: async request => {
                requests.push(request);
                return respond(request);
            },
        };
        return { host, requests, opened };
    }

    it('filters by state chip, distinguishing merged from closed', () => {
        const list = [
            pullRequest({ number: 1, state: 'open' }),
            pullRequest({ number: 2, state: 'merged' }),
            pullRequest({ number: 3, state: 'closed' }),
        ];
        const numbers = (state: 'all' | 'open' | 'merged' | 'closed'): number[] =>
            filterMobileProjectsSidebarPullRequests(list, { state, tab: 'all' }).map(pr => pr.number);
        expect(numbers('all')).to.deep.equal([3, 2, 1]);
        expect(numbers('open')).to.deep.equal([1]);
        expect(numbers('merged')).to.deep.equal([2]);
        expect(numbers('closed')).to.deep.equal([3]);
        expect(filterMobileProjectsSidebarPullRequests(list, { state: 'all', tab: 'all', query: 'acme/app' })).to.have.length(3);
    });

    it('loads all states by default, shows repo names and pages with "Load more"', async () => {
        const { host, requests } = createSearchHost(request => request.page === 1
            ? {
                pullRequests: [pullRequest({ number: 5, state: 'merged' }), pullRequest({ number: 4, repo: 'web', state: 'closed' })],
                page: 1,
                hasMore: true,
                signedIn: true,
            }
            : { pullRequests: [pullRequest({ number: 1 })], page: 2, hasMore: false, signedIn: true });
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);

        ui.render(container);
        await flush();

        expect(requests[0]).to.deep.include({ state: 'all', page: 1, force: false });
        expect(requests[0].repositories).to.deep.equal(['other/lib']);
        const activeChip = container.querySelector('.theia-mobile-work-hub-pull-requests-state-chip.theia-mod-active') as HTMLElement;
        expect(activeChip.dataset.state).to.equal('all');
        const repos = [...container.querySelectorAll('.theia-mobile-work-hub-pull-request-repo')].map(element => element.textContent);
        expect(repos).to.deep.equal(['acme/app', 'acme/web']);

        const loadMore = container.querySelector('.theia-mobile-work-hub-pull-requests-load-more') as HTMLButtonElement;
        expect(loadMore.textContent).to.equal('Load more');
        loadMore.click();
        await flush();

        expect(requests[1]).to.deep.include({ state: 'all', page: 2 });
        expect(container.querySelectorAll('.theia-mobile-work-hub-pull-request-item')).to.have.length(3);
        expect(container.querySelector('.theia-mobile-work-hub-pull-requests-load-more')).to.equal(null);
    });

    it('keeps the results scroll position when the sidebar rebuilds the list', async () => {
        const { host } = createSearchHost(() => ({
            pullRequests: [pullRequest({ number: 2 }), pullRequest({ number: 1 })],
            page: 1,
            hasMore: false,
            signedIn: true,
        }));
        // jsdom has no layout: keep scrollTop per element so the rebuild can be observed.
        const scrollTops = new WeakMap<Element, number>();
        const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
        Object.defineProperty(Element.prototype, 'scrollTop', {
            configurable: true,
            get(this: Element): number { return scrollTops.get(this) ?? 0; },
            set(this: Element, value: number) { scrollTops.set(this, value); },
        });
        try {
            const ui = new MobileProjectsPullRequestsSidebarUi(host);
            const container = document.createElement('div');
            document.body.append(container);
            ui.render(container);
            await flush();
            container.querySelector('.theia-mobile-work-hub-pull-requests-results')!.scrollTop = 240;

            // Inbox polling / forced sidebar refresh re-render the whole panel.
            ui.render(container);

            const results = container.querySelector('.theia-mobile-work-hub-pull-requests-results')!;
            expect(results.querySelectorAll('.theia-mobile-work-hub-pull-request-item')).to.have.length(2);
            expect(results.scrollTop).to.equal(240);
        } finally {
            Object.defineProperty(Element.prototype, 'scrollTop', original);
        }
    });

    it('keeps a separate paged list per state chip', async () => {
        const { host, requests } = createSearchHost(request => ({
            pullRequests: request.state === 'merged' ? [pullRequest({ number: 9, state: 'merged' })] : [pullRequest({ number: 1 })],
            page: 1,
            hasMore: false,
            signedIn: true,
        }));
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);
        ui.render(container);
        await flush();

        ui.setStateFilter('merged');
        await flush();
        expect(requests.map(request => request.state)).to.deep.equal(['all', 'merged']);
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 9');

        ui.setStateFilter('all');
        await flush();
        // Cached per chip: switching back does not search again.
        expect(requests).to.have.length(2);
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 1');
    });

    it('applies each view tab and state chip to the search request and visible results', async () => {
        const { host, requests } = createSearchHost(request => {
            const state = request.state === 'all' ? 'open' : request.state;
            const number = request.view === 'all'
                ? ({ all: 1, open: 2, merged: 3, closed: 4 } as const)[request.state]
                : request.view === 'reviewing'
                    ? ({ all: 5, open: 6, merged: 7, closed: 8 } as const)[request.state]
                    : ({ all: 9, open: 10, merged: 11, closed: 12 } as const)[request.state];
            return {
                pullRequests: [pullRequest({
                    number,
                    author: request.view === 'created' ? 'octo' : 'someone-else',
                    state,
                })],
                page: request.page ?? 1,
                hasMore: false,
                signedIn: true,
            };
        });
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);

        ui.render(container);
        await flush();
        expect(requests[0]).to.deep.include({ view: 'all', state: 'all' });
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 1');

        for (const state of ['open', 'merged', 'closed', 'all'] as const) {
            (container.querySelector(`[data-state="${state}"]`) as HTMLButtonElement).click();
            await flush();
            const activeChip = container.querySelector('.theia-mobile-work-hub-pull-requests-state-chip.theia-mod-active') as HTMLElement;
            expect(activeChip.dataset.state).to.equal(state);
            expect(requests.some(request => request.view === 'all' && request.state === state)).to.equal(true);
            expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal(`PR ${{ open: 2, merged: 3, closed: 4, all: 1 }[state]}`);
        }

        (container.querySelector('[data-view="reviewing"]') as HTMLButtonElement).click();
        await flush();
        expect(requests[requests.length - 1]).to.deep.include({ view: 'reviewing', state: 'all' });
        expect(container.querySelector('[data-view="reviewing"]')?.getAttribute('aria-selected')).to.equal('true');
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 5');

        (container.querySelector('[data-state="merged"]') as HTMLButtonElement).click();
        await flush();
        expect(requests[requests.length - 1]).to.deep.include({ view: 'reviewing', state: 'merged' });
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 7');

        (container.querySelector('[data-view="created"]') as HTMLButtonElement).click();
        await flush();
        expect(requests[requests.length - 1]).to.deep.include({ view: 'created', state: 'merged' });
        expect(container.querySelector('[data-view="created"]')?.getAttribute('aria-selected')).to.equal('true');
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 11');

        (container.querySelector('[data-view="all"]') as HTMLButtonElement).click();
        await flush();
        expect(container.querySelector('[data-view="all"]')?.getAttribute('aria-selected')).to.equal('true');
        expect(requests.some(request => request.view === 'all' && request.state === 'merged')).to.equal(true);
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent).to.equal('PR 3');
    });

    it('keeps the sign-in state after the inbox refresh rewrites the shared GitHub flag (expired session)', async () => {
        const { host } = createSearchHost(request => ({ pullRequests: [], page: request.page ?? 1, hasMore: false, signedIn: false }));
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);
        ui.render(container);
        await flush();
        expect(container.textContent).to.contain('Connect GitHub');

        // The inbox refresh sets the flag back (true after /auth/session, undefined without project repositories).
        host.inboxGithubSignedIn = undefined;
        ui.render(container);
        await flush();
        expect(container.textContent).to.contain('Connect GitHub');
        expect(container.textContent).not.to.contain('No pull requests yet');
    });

    it('shows an error state with retry when the search fails', async () => {
        let fail = true;
        const { host } = createSearchHost(() => {
            if (fail) {
                throw new Error('boom');
            }
            return { pullRequests: [pullRequest({ number: 2 })], page: 1, hasMore: false, signedIn: true };
        });
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);
        ui.render(container);
        await flush();

        expect(container.textContent).to.contain('Could not load pull requests');
        fail = false;
        (container.querySelector('.theia-mobile-work-hub-pull-requests-sign-in') as HTMLButtonElement).click();
        await flush();
        expect(container.querySelectorAll('.theia-mobile-work-hub-pull-request-item')).to.have.length(1);
    });

    it('hydrates a partial pull request from another repository when it is opened', async () => {
        const { host, opened } = createSearchHost(() => ({
            pullRequests: [pullRequest({ number: 7, owner: 'someone', repo: 'elsewhere' })],
            page: 1,
            hasMore: false,
            signedIn: true,
        }));
        const updated: QaapGithubPullRequestSummary[] = [];
        host.updatePullRequestDetail = pr => updated.push(pr);
        host.fetchPullRequestDetail = async (owner, repo, number) =>
            pullRequest({ number, owner, repo, branch: 'feature', base: 'main', adds: 3, dels: 1, partial: undefined });
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);
        ui.render(container);
        await flush();

        (container.querySelector('.theia-mobile-work-hub-pull-request-item') as HTMLButtonElement).click();
        await flush();

        expect(opened[0]).to.deep.include({ owner: 'someone', repo: 'elsewhere', number: 7, partial: true });
        expect(updated).to.have.length(1);
        expect(updated[0]).to.deep.include({ owner: 'someone', repo: 'elsewhere', branch: 'feature' });
        expect(container.querySelector('.theia-mobile-work-hub-pull-request-meta')?.textContent).to.contain('feature → main');
    });

    it('hydrates a full list pull request too, so the detail gets its checks', async () => {
        const { host } = createSearchHost(() => ({
            pullRequests: [pullRequest({ number: 8, partial: undefined, adds: 1, dels: 0 })],
            page: 1,
            hasMore: false,
            signedIn: true,
        }));
        const fetched: number[] = [];
        const updated: QaapGithubPullRequestSummary[] = [];
        host.updatePullRequestDetail = pr => updated.push(pr);
        host.fetchPullRequestDetail = async (owner, repo, number) => {
            fetched.push(number);
            return pullRequest({ number, owner, repo, partial: undefined, adds: 1, dels: 0, tests: 'passing' });
        };
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);
        ui.render(container);
        await flush();

        (container.querySelector('.theia-mobile-work-hub-pull-request-item') as HTMLButtonElement).click();
        await flush();

        expect(fetched).to.deep.equal([8]);
        expect(updated).to.have.length(1);
        expect(updated[0].tests).to.equal('passing');
    });

    it('shows the harness that made a task pull request in place of the author', async () => {
        const { host } = createSearchHost(() => ({
            pullRequests: [
                pullRequest({ number: 1 }),
                pullRequest({ number: 2, adds: 4, dels: 2, partial: undefined }),
                pullRequest({ number: 3 }),
            ],
            page: 1,
            hasMore: false,
            signedIn: true,
        }));
        Object.assign(host, {
            conversations: {
                listAllSummaries: () => [
                    { agentId: 'codex', lastTurnAgentId: 'claude', updatedAt: 1, taskPullRequest: { owner: 'ACME', repo: 'App', number: 2, branch: 'qaap/task/a' } },
                    { agentId: 'mystery-harness', updatedAt: 1, taskPullRequest: { owner: 'acme', repo: 'app', number: 3, branch: 'qaap/task/b' } },
                ],
            },
        });
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);
        ui.render(container);
        await flush();

        const items = Array.from(container.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-pull-request-item'));
        const byNumber = (n: number): HTMLElement => items.find(item => item.querySelector('.theia-mobile-work-hub-pull-request-title')?.textContent === `PR ${n}`)!;
        const stats = (n: number): string | undefined => byNumber(n).querySelector('.theia-mobile-work-hub-pull-request-stats')?.textContent ?? undefined;

        expect(stats(1)).to.equal('#1 · @octo');
        expect(!!byNumber(1).querySelector('.theia-mobile-work-hub-pull-request-harness')).to.equal(false);

        expect(stats(2)).to.equal('#2 · Made by Claude Code · +4 -2');
        expect(!!byNumber(2).querySelector('.theia-mobile-work-hub-pull-request-harness .theia-qaap-agent-brand-icon')).to.equal(true);
        expect(byNumber(2).getAttribute('aria-label')).to.contain('made by Claude Code');

        expect(stats(3)).to.equal('#3 · Made by mystery-harness');
        expect(!!byNumber(3).querySelector('.theia-mobile-work-hub-pull-request-harness .codicon-hubot')).to.equal(true);
    });

    it('reuses an in-flight first-page search on non-forced reload and shows errors instead of skeletons while inbox loads', async () => {
        let searchCalls = 0;
        let rejectSearch!: (error: Error) => void;
        const host: MobileProjectsPullRequestsSidebarHost = {
            inboxPullRequests: [],
            inboxPullRequestsLoading: true,
            inboxPullRequestsLoaded: false,
            inboxGithubSignedIn: true,
            refreshInboxPullRequests: async () => undefined,
            openPullRequestDetail: () => undefined,
            searchPullRequests: () => {
                searchCalls++;
                return new Promise<QaapGithubPullRequestSearchResponse>((_resolve, reject) => {
                    rejectSearch = reject;
                });
            },
        };
        const ui = new MobileProjectsPullRequestsSidebarUi(host);
        const container = document.createElement('div');
        document.body.append(container);

        ui.render(container);
        expect(searchCalls).to.equal(1);
        expect(container.querySelector('.q-skeleton')).to.not.equal(null);

        // Non-forced reload while page 1 is already in flight must not launch a duplicate search.
        await ui.reloadSearch(false);
        expect(searchCalls).to.equal(1);

        // Once search fails, render the error state rather than staying stuck on skeletons while inbox is still loading.
        rejectSearch(new Error('GitHub search timed out'));
        await flush();

        expect(container.querySelector('.q-skeleton')).to.equal(null);
        expect(container.textContent).to.contain('GitHub search timed out');
    });
});
