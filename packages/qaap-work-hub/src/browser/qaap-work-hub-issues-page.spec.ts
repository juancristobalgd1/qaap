// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type {
    QaapGithubIssueDetailResponse,
    QaapGithubIssueSearchResponse,
    QaapGithubIssueSummary,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapWorkHubIssuesClient, type QaapWorkHubIssuesSearchParams } from './qaap-work-hub-issues-client';
import {
    buildWorkOnIssuePrompt,
    QAAP_WORK_HUB_ISSUES_ACTIVE_CLASS,
    QAAP_WORK_HUB_ISSUES_HOST_CLASS,
    QaapWorkHubIssuesPage,
} from './qaap-work-hub-issues-page';

disableImportJSDOM();

class StubIssuesClient extends QaapWorkHubIssuesClient {
    readonly searchCalls: QaapWorkHubIssuesSearchParams[] = [];
    readonly detailCalls: Array<{ owner: string; repo: string; number: number }> = [];
    nextSearchResponse: QaapGithubIssueSearchResponse = {
        issues: [],
        page: 1,
        hasMore: false,
        totalCount: 0,
        signedIn: true,
    };
    nextDetailResponse: QaapGithubIssueDetailResponse = {
        comments: [],
    };

    override async searchIssues(params: QaapWorkHubIssuesSearchParams): Promise<QaapGithubIssueSearchResponse> {
        this.searchCalls.push(params);
        return this.nextSearchResponse;
    }

    override async getIssueDetail(owner: string, repo: string, number: number): Promise<QaapGithubIssueDetailResponse> {
        this.detailCalls.push({ owner, repo, number });
        return this.nextDetailResponse;
    }
}

function makeIssue(overrides: Partial<QaapGithubIssueSummary> = {}): QaapGithubIssueSummary {
    return {
        owner: 'acme',
        repo: 'web',
        number: 12,
        title: 'Button alignment off on mobile',
        body: 'Steps to reproduce:\n1. Open Work Hub on iPhone.',
        state: 'open',
        author: 'octocat',
        labels: [{ name: 'bug', color: 'd73a4a' }],
        assignees: [],
        comments: 2,
        htmlUrl: 'https://github.com/acme/web/issues/12',
        createdAt: '2026-10-01T10:00:00Z',
        updatedAt: '2026-10-02T10:00:00Z',
        ...overrides,
    };
}

async function flushPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

describe('QaapWorkHubIssuesPage', () => {
    let disableJSDOM: (() => void) | undefined;
    let root: HTMLElement;
    let host: HTMLElement;
    let headerTabsSlot: HTMLElement;
    let client: StubIssuesClient;
    let page: QaapWorkHubIssuesPage;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        root = document.createElement('div');
        root.className = 'theia-mobile-projects';
        headerTabsSlot = document.createElement('div');
        headerTabsSlot.className = 'qaap-work-hub-header-conversation-tabs';
        host = document.createElement('div');
        host.className = 'theia-mobile-projects-scroll';
        root.append(headerTabsSlot, host);
        document.body.append(root);
        client = new StubIssuesClient();
    });

    afterEach(() => {
        page?.dispose();
        root?.remove();
        document.querySelectorAll('.qaap-work-hub-issues-popover').forEach(el => el.remove());
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('renders the T3-style toolbar, provider header, breadcrumb, and empty state', async () => {
        const visibilityChanges: boolean[] = [];
        page = new QaapWorkHubIssuesPage({
            resolveHost: () => host,
            resolveHeaderTabsSlot: () => headerTabsSlot,
            listProjects: () => [
                { label: 'acme/web', repoFullName: 'acme/web' },
                { label: 'acme/api', repoFullName: 'acme/api' },
                { label: 'acme/docs', repoFullName: 'acme/docs' },
            ],
            onDidChangeVisibility: visible => visibilityChanges.push(visible),
            client,
            now: () => Date.parse('2026-10-02T12:00:00Z'),
        });

        page.show();
        await flushPromises();

        expect(page.isVisible()).to.equal(true);
        expect(host.classList.contains(QAAP_WORK_HUB_ISSUES_HOST_CLASS)).to.equal(true);
        expect(root.classList.contains(QAAP_WORK_HUB_ISSUES_ACTIVE_CLASS)).to.equal(true);
        expect(visibilityChanges).to.deep.equal([true]);
        expect(page.headerCrumbs.textContent).to.equal('Issues');

        const providerHead = page.node.querySelector('.qaap-work-hub-issues-provider-head')!;
        expect(providerHead.textContent).to.include('GitHub');
        expect(providerHead.textContent).to.include('github.com');
        expect(providerHead.textContent).to.include('3 projects');

        const empty = page.node.querySelector('.qaap-work-hub-issues-empty')!;
        expect(empty.textContent).to.equal('No issues under these filters.');

        expect(client.searchCalls).to.have.lengthOf(1);
        expect(client.searchCalls[0]).to.deep.equal({
            state: 'open',
            involvement: 'all',
            sort: 'updated',
            query: '',
            label: '',
            repositories: ['acme/web', 'acme/api', 'acme/docs'],
            page: 1,
        });

        QaapWorkHubIssuesPage.hideAll();
        expect(page.isVisible()).to.equal(false);
        expect(host.classList.contains(QAAP_WORK_HUB_ISSUES_HOST_CLASS)).to.equal(false);
        expect(root.classList.contains(QAAP_WORK_HUB_ISSUES_ACTIVE_CLASS)).to.equal(false);
        expect(visibilityChanges).to.deep.equal([true, false]);
    });

    it('updates search parameters via Sort, Views, and Source popovers', async () => {
        page = new QaapWorkHubIssuesPage({
            resolveHost: () => host,
            resolveHeaderTabsSlot: () => headerTabsSlot,
            listProjects: () => [
                { label: 'acme/web', repoFullName: 'acme/web' },
                { label: 'acme/api', repoFullName: 'acme/api' },
            ],
            client,
        });

        page.show();
        await flushPromises();

        // Pick "Most commented" from Sort popover
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-issues-sort-btn')!.click();
        const sortItems = Array.from(document.querySelectorAll<HTMLButtonElement>('.qaap-work-hub-issues-popover-item'));
        sortItems.find(item => item.textContent?.includes('Most commented'))!.click();
        await flushPromises();
        expect(client.searchCalls[client.searchCalls.length - 1].sort).to.equal('comments');

        // Pick "Assigned to me" preset from Views popover
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-issues-views-btn')!.click();
        const viewItems = Array.from(document.querySelectorAll<HTMLButtonElement>('.qaap-work-hub-issues-popover-item'));
        viewItems.find(item => item.textContent?.includes('Assigned to me'))!.click();
        await flushPromises();
        expect(client.searchCalls[client.searchCalls.length - 1].involvement).to.equal('assigned');

        // Pick single repository from Source popover
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-issues-source-btn')!.click();
        const sourceItems = Array.from(document.querySelectorAll<HTMLButtonElement>('.qaap-work-hub-issues-popover-item'));
        sourceItems.find(item => item.textContent?.includes('acme/api'))!.click();
        await flushPromises();
        expect(client.searchCalls[client.searchCalls.length - 1].repositories).to.deep.equal(['acme/api']);
        expect(page.node.querySelector('.qaap-work-hub-issues-source-btn')!.textContent).to.equal('api');
        expect(page.node.querySelector('.qaap-work-hub-issues-source-btn .codicon-folder')).to.not.equal(null);
    });

    it('offers the sign-in itself when there is no GitHub account', async () => {
        client.nextSearchResponse = { issues: [], page: 1, hasMore: false, totalCount: 0, signedIn: false };
        let started = 0;
        page = new QaapWorkHubIssuesPage({ resolveHost: () => host, resolveHeaderTabsSlot: () => headerTabsSlot, listProjects: () => [], client, startSignIn: () => { started++; } });
        page.show();
        await flushPromises();
        [...page.node.querySelectorAll('button')].find(button => button.textContent === 'Connect GitHub')!.click();
        expect(started).to.equal(1);
    });

    it('renders issue rows, opens inline detail with comments, and triggers Work on issue', async () => {
        const issue = makeIssue();
        client.nextSearchResponse = {
            issues: [issue],
            page: 1,
            hasMore: false,
            totalCount: 1,
            signedIn: true,
        };
        client.nextDetailResponse = {
            issue,
            comments: [{
                id: 1,
                author: 'reviewer',
                body: 'Confirmed on iOS Safari.',
                createdAt: '2026-10-02T11:00:00Z',
                updatedAt: '2026-10-02T11:00:00Z',
            }],
        };

        const worked: Array<{ issue: QaapGithubIssueSummary; prompt: string }> = [];
        page = new QaapWorkHubIssuesPage({
            resolveHost: () => host,
            resolveHeaderTabsSlot: () => headerTabsSlot,
            listProjects: () => [{ label: 'acme/web', repoFullName: 'acme/web' }],
            workOnIssue: (picked, prompt) => { worked.push({ issue: picked, prompt }); },
            client,
            now: () => Date.parse('2026-10-02T12:00:00Z'),
        });

        page.show();
        await flushPromises();

        const rows = page.node.querySelectorAll('.qaap-work-hub-issues-row');
        expect(rows).to.have.lengthOf(1);
        expect(rows[0].textContent).to.include('Button alignment off on mobile');
        expect(rows[0].textContent).to.include('bug');

        // Click row to open detail view
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-issues-row-main')!.click();
        await flushPromises();

        expect(client.detailCalls).to.deep.equal([{ owner: 'acme', repo: 'web', number: 12 }]);
        expect(page.headerCrumbs.textContent).to.include('acme/web #12');
        expect(page.node.querySelector('.qaap-work-hub-issues-detail-body')!.textContent).to.include('Steps to reproduce');
        expect(page.node.querySelector('.qaap-work-hub-issues-comment-body')!.textContent).to.equal('Confirmed on iOS Safari.');

        // Click "Work on issue" from detail view
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-issues-primary-btn')!.click();
        expect(worked).to.have.lengthOf(1);
        expect(worked[0].issue.number).to.equal(12);
        expect(worked[0].prompt).to.equal(buildWorkOnIssuePrompt(issue));
    });

    it('preserves search input element and focus when reload completes', async () => {
        page = new QaapWorkHubIssuesPage({
            resolveHost: () => host,
            resolveHeaderTabsSlot: () => headerTabsSlot,
            listProjects: () => [{ label: 'acme/web', repoFullName: 'acme/web' }],
            client,
        });

        page.show();
        await flushPromises();

        const searchInput = page.node.querySelector<HTMLInputElement>('.qaap-work-hub-issues-search-input')!;
        searchInput.focus();
        searchInput.value = 'login';
        searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));

        await page.reload();

        const searchInputAfter = page.node.querySelector<HTMLInputElement>('.qaap-work-hub-issues-search-input')!;
        expect(searchInputAfter).to.equal(searchInput);
        expect(document.activeElement).to.equal(searchInput);
    });
});
