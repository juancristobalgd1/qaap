// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    fetchQaapGithubPullRequestFiles,
    fetchQaapGithubActionsJobLog,
    mergeQaapGithubPullRequest,
    rerunQaapGithubFailedJobs,
    writeQaapGithubPullRequest,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type {
    QaapGithubJobLogResponse,
    QaapGithubPullRequestCheck,
    QaapGithubPullRequestFilesResponse,
    QaapGithubPullRequestSummary,
    QaapGithubPullRequestTimelineEvent,
    QaapGithubPullRequestWriteRequest,
    QaapGithubRerunFailedJobsRequest,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QAAP_GITHUB_TIMELINE_TEXT_LIMIT } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { nls } from '@theia/core/lib/common/nls';
import { hasPullRequestDiffStat } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-diff-stat';
import { renderGithubMarkdown } from './qaap-github-markdown';
import { QaapPullRequestCodeView } from './qaap-pull-request-code-view';
import { QaapPullRequestTimelineView } from './qaap-pull-request-timeline-view';

export interface MobileProjectsPullRequestDetailHost {
    pullRequestDetail: QaapGithubPullRequestSummary | undefined;
    inboxPullRequests: QaapGithubPullRequestSummary[];
    inboxPullRequestsLoading: boolean;
    inboxPullRequestsLoaded: boolean;
    inboxGithubSignedIn: boolean | undefined;
    scroll: HTMLElement;

    closePullRequestDetail(): void;
    refreshInboxPullRequests(projects?: import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectEntry[], force?: boolean): Promise<void>;
    /** Lets the all-pull-requests navigator flip the merged PR's state without a full reload. */
    onPullRequestMerged?(pullRequest: QaapGithubPullRequestSummary): void;
    /** Asks GitHub for the pull request again, after something was published on it. */
    reloadPullRequest?(pullRequest: QaapGithubPullRequestSummary): Promise<void>;
    /** The changed files; replaced in tests. */
    loadPullRequestFiles?(pullRequest: QaapGithubPullRequestSummary): Promise<QaapGithubPullRequestFilesResponse>;
    /** Publishes on GitHub; replaced in tests. */
    writePullRequest?(request: QaapGithubPullRequestWriteRequest): Promise<void>;
    /** The last lines of one Actions job log; replaced in tests. */
    readJobLog?(owner: string, repo: string, jobId: number): Promise<QaapGithubJobLogResponse>;
    /** Re-runs the failed jobs of one workflow run; replaced in tests. */
    rerunFailedJobs?(request: QaapGithubRerunFailedJobsRequest): Promise<void>;
}

/** A failed check's log as the detail shows it: loading, the loaded tail, or why it could not be read. */
export type PullRequestCheckLogState =
    { readonly status: 'loading' }
    | { readonly status: 'loaded'; readonly log: QaapGithubJobLogResponse }
    | { readonly status: 'error'; readonly message: string };

/** A re-run of one workflow run's failed jobs: pending, started, or refused with GitHub's reason. */
export type PullRequestRerunState =
    { readonly status: 'pending' }
    | { readonly status: 'done' }
    | { readonly status: 'error'; readonly message: string };

/** GitHub's clock and this one may differ by this much when a published entry is matched with the timeline's. */
const PUBLISHED_CLOCK_SKEW_MS = 5 * 60_000;

export type MobileProjectsPullRequestDetailTab = 'summary' | 'timeline' | 'code';
type PullRequestDetailTab = MobileProjectsPullRequestDetailTab;
export type PullRequestCommentDialogMode = 'comment' | 'review';
export type PullRequestReviewVerdict = 'approve' | 'comment' | 'request_changes';

type PullRequestCheckState = 'failed' | 'running' | 'queued' | 'passed' | 'skipped';
/** What needs a look first, then what is still moving, then what is done. */
const CHECK_STATE_ORDER: readonly PullRequestCheckState[] = ['failed', 'running', 'queued', 'passed', 'skipped'];

/** Main-content pull-request detail surface opened from the sidebar navigator. */
export class MobileProjectsPullRequestDetailUi {

    protected activeTab: PullRequestDetailTab = 'summary';
    protected readonly codeView = new QaapPullRequestCodeView(pullRequest => this.host.loadPullRequestFiles?.(pullRequest)
        ?? fetchQaapGithubPullRequestFiles(pullRequest.owner, pullRequest.repo, pullRequest.number));
    protected readonly openedCommits = new Set<string>();
    protected descriptionEditing = false;
    protected descriptionExpanded = true;
    protected checksExpanded = true;
    /** Job ids whose log is shown under their check. */
    protected readonly openCheckLogs = new Set<number>();
    protected readonly checkLogs = new Map<number, PullRequestCheckLogState>();
    protected readonly rerunStates = new Map<number, PullRequestRerunState>();
    protected mergeConfirming = false;
    protected merging = false;
    protected merged = false;
    protected notice = '';
    protected description = '';
    protected commentDraft = '';
    protected localTimelineEntries: QaapGithubPullRequestTimelineEvent[] = [];
    protected commentDialogOpen = false;
    protected commentDialogMode: PullRequestCommentDialogMode = 'comment';
    protected reviewVerdict: PullRequestReviewVerdict = 'comment';
    protected pendingCommentFocus = false;
    protected popoverListenersCleanup: (() => void) | undefined;
    protected readonly topbarEl = document.createElement('div');
    protected renderedPullRequestKey = '';
    /** The data last drawn: a refresh that brings nothing new leaves the page (and its running spinners) alone. */
    protected renderedPullRequest: string | undefined;
    /** The description was changed here; a refresh must not put GitHub's text back over it. */
    protected descriptionEdited = false;
    /** GitHub's text when the edit started: a refresh meanwhile must not make somebody else's change look like the starting point. */
    protected descriptionBaseline = '';
    protected savingDescription = false;
    /** The comment or review on its way to GitHub. */
    protected publishing = false;
    protected publishError = '';

    constructor(protected readonly host: MobileProjectsPullRequestDetailHost) { }

    getActiveTab(): MobileProjectsPullRequestDetailTab {
        return this.activeTab;
    }

    setActiveTab(tab: MobileProjectsPullRequestDetailTab): void {
        this.activeTab = tab;
    }

    openChat(): void {
        if (!this.host.pullRequestDetail) {
            return;
        }
        this.commentDialogOpen = true;
        this.commentDialogMode = 'comment';
        this.pendingCommentFocus = true;
        this.render();
    }

    toggleMergeConfirmation(): void {
        const pullRequest = this.host.pullRequestDetail;
        if (!pullRequest || this.merged || this.merging || !this.canMerge(pullRequest)) {
            return;
        }
        this.mergeConfirming = !this.mergeConfirming;
        this.render();
    }

    renderEmpty(): void {
        this.disposePopoverListeners();
        this.commentDialogOpen = false;
        this.topbarEl.replaceChildren();
        const root = document.createElement('div');
        root.className = 'theia-mobile-work-hub-pull-request-empty-detail';

        const icon = document.createElement('span');
        icon.className = 'codicon codicon-git-pull-request';
        icon.setAttribute('aria-hidden', 'true');

        const title = document.createElement('h2');
        const body = document.createElement('p');
        if (!this.host.inboxPullRequestsLoaded && this.host.inboxPullRequestsLoading) {
            title.textContent = nls.localize('qaap/pullRequests/loadingDetail', 'Loading pull requests…');
            body.textContent = nls.localize('qaap/pullRequests/loadingDetailBody', 'Fetching pull requests from GitHub.');
        } else if (this.host.inboxGithubSignedIn === false) {
            title.textContent = nls.localize('qaap/pullRequests/connectDetail', 'Connect GitHub');
            body.textContent = nls.localize('qaap/pullRequests/connectDetailBody', 'Sign in with GitHub to see your pull requests.');
        } else if (this.host.inboxPullRequests.length > 0) {
            title.textContent = nls.localize('qaap/pullRequests/selectDetail', 'Select a pull request');
            body.textContent = nls.localize('qaap/pullRequests/selectDetailBody', 'Choose a pull request from the sidebar to view its details.');
        } else {
            title.textContent = nls.localize('qaap/pullRequests/noDetailTitle', 'Ready when you open a pull request');
            body.textContent = nls.localize(
                'qaap/pullRequests/noDetailDescription',
                'Ask an agent to open a pull request or create one on GitHub — checks, diffs, and review threads will show up here.',
            );
        }

        root.append(icon, title, body);
        this.host.scroll.replaceChildren(root);
    }

    render(): void {
        this.disposePopoverListeners();
        const pullRequest = this.host.pullRequestDetail;
        if (!pullRequest) {
            this.commentDialogOpen = false;
            this.topbarEl.replaceChildren();
            this.host.scroll.replaceChildren();
            return;
        }
        const key = `${pullRequest.owner}/${pullRequest.repo}#${pullRequest.number}`;
        if (key !== this.renderedPullRequestKey) {
            this.renderedPullRequestKey = key;
            this.activeTab = 'summary';
            this.openedCommits.clear();
            this.descriptionEditing = false;
            this.descriptionEdited = false;
            this.description = pullRequest.description?.trim() ?? '';
            this.publishError = '';
            this.commentDraft = '';
            this.localTimelineEntries = [];
            this.commentDialogOpen = false;
            this.commentDialogMode = 'comment';
            this.reviewVerdict = 'comment';
            this.pendingCommentFocus = false;
            this.merged = pullRequest.state === 'merged';
            this.mergeConfirming = false;
            this.notice = '';
        }

        if (!this.descriptionEditing && pullRequest.description?.replace(/\r\n/g, '\n').trim() === this.description.trim()) {
            this.descriptionEdited = false;
        }
        if (!this.descriptionEditing && !this.descriptionEdited) {
            // The list opens a pull request with what it knows; its own text arrives with the detail.
            this.description = pullRequest.description?.trim() ?? '';
        }
        this.merged = this.merged || pullRequest.state === 'merged';
        this.renderedPullRequest = JSON.stringify(pullRequest);

        const root = document.createElement('div');
        root.className = 'theia-mobile-work-hub-pull-request-detail qaap-pr';
        root.append(this.createHeader(pullRequest));
        if (this.notice) {
            const notice = document.createElement('div');
            notice.className = 'theia-mobile-work-hub-pull-request-notice';
            notice.textContent = this.notice;
            root.append(notice);
        }
        if (this.mergeConfirming) {
            root.append(this.createMergeConfirmation(pullRequest));
        }
        root.append(this.createTabBar(pullRequest));
        if (this.activeTab === 'code') {
            this.codeView.show(pullRequest);
            root.append(this.codeView.element);
        } else if (this.activeTab === 'timeline') {
            root.append(this.createTimelineView(pullRequest));
        } else {
            root.append(this.createSummaryView(pullRequest));
        }
        const floatingDock = this.createFloatingCommentDock();
        this.host.scroll.replaceChildren(root, floatingDock);
        if (this.commentDialogOpen && this.pendingCommentFocus) {
            this.pendingCommentFocus = false;
            const textarea = floatingDock.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea');
            textarea?.focus();
        }
    }

    /**
     * Shows newer data of the pull request on screen. While someone is writing only the checks move, so the text and the
     * caret stay where they are.
     */
    refresh(): void {
        const pullRequest = this.host.pullRequestDetail;
        const root = this.host.scroll.querySelector('.qaap-pr');
        if (!pullRequest || !root || `${pullRequest.owner}/${pullRequest.repo}#${pullRequest.number}` !== this.renderedPullRequestKey) {
            this.render();
            return;
        }
        if (JSON.stringify(pullRequest) === this.renderedPullRequest) {
            return;
        }
        if (this.commentDialogOpen || this.descriptionEditing) {
            this.renderTopbar(pullRequest);
            root.querySelector('.qaap-pr-checks-rollup')?.replaceWith(this.createChecksRollup(pullRequest));
            root.querySelector('.qaap-pr-checks')?.replaceWith(this.createChecksContent(pullRequest));
            return;
        }
        this.render();
    }

    /**
     * Header (its back · owner/repo #N ↗ · merge row is the hub header's, see {@link getTopbar}): the title; author avatar, "updated …" and a copyable
     * `gh pr checkout N`; then base ← head with the file count and the line stats.
     */
    protected createHeader(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const header = document.createElement('header');
        header.className = 'qaap-pr-header';

        this.renderTopbar(pullRequest);

        const title = document.createElement('h1');
        title.className = 'qaap-pr-title';
        title.textContent = pullRequest.title;
        title.title = pullRequest.title;

        const byline = document.createElement('div');
        byline.className = 'qaap-pr-byline';
        const person = document.createElement('span');
        person.className = 'qaap-pr-person';
        const badge = document.createElement('span');
        badge.className = `theia-mobile-work-hub-pull-request-badge qaap-pr-state theia-mod-${this.stateModifier(pullRequest)}`;
        const badgeIcon = document.createElement('span');
        badgeIcon.className = `codicon ${this.stateIconClass(pullRequest)}`;
        badgeIcon.setAttribute('aria-hidden', 'true');
        badge.append(badgeIcon, this.stateLabel(pullRequest));
        person.append(badge, this.createAvatar(pullRequest.author, pullRequest.authorAvatarUrl));
        const author = document.createElement('span');
        author.className = 'qaap-pr-author';
        author.textContent = pullRequest.author;
        const updated = document.createElement('span');
        updated.className = 'qaap-pr-muted';
        updated.textContent = `· ${nls.localize('qaap/pullRequests/updated', 'updated {0}', this.formatCompactRelativeTime(pullRequest.updatedAt))}`;
        updated.title = new Date(pullRequest.updatedAt).toLocaleString();
        person.append(author, updated);
        const checkout = document.createElement('button');
        checkout.type = 'button';
        checkout.className = 'qaap-pr-checkout';
        const checkoutCommand = `gh pr checkout ${pullRequest.number}`;
        checkout.textContent = checkoutCommand;
        checkout.title = nls.localize('qaap/pullRequests/copyCheckout', 'Copy the checkout command');
        checkout.addEventListener('click', () => {
            void navigator.clipboard?.writeText(checkoutCommand).then(() => {
                this.notice = nls.localize('qaap/pullRequests/checkoutCopied', 'Copied: {0}', checkoutCommand);
                this.render();
            }, () => undefined);
        });
        byline.append(person, checkout);

        const branches = document.createElement('div');
        branches.className = 'qaap-pr-branches';
        const refs = document.createElement('span');
        refs.className = 'qaap-pr-refs';
        refs.textContent = `${pullRequest.base}  ←  ${pullRequest.branch}`;
        refs.title = `${pullRequest.branch} → ${pullRequest.base}`;
        const stats = document.createElement('span');
        stats.className = 'qaap-pr-diffstat';
        const fileIcon = document.createElement('span');
        fileIcon.className = 'codicon codicon-diff';
        fileIcon.setAttribute('aria-hidden', 'true');
        const parts: HTMLElement[] = [fileIcon];
        if (Number.isFinite(pullRequest.files)) {
            const files = document.createElement('span');
            files.textContent = pullRequest.files === 1
                ? nls.localize('qaap/pullRequests/fileCountOne', '1 file')
                : nls.localize('qaap/pullRequests/fileCount', '{0} files', String(pullRequest.files));
            parts.push(files);
        }
        if (hasPullRequestDiffStat(pullRequest)) {
            const adds = document.createElement('span');
            adds.className = 'qaap-pr-adds';
            adds.textContent = `+${pullRequest.adds}`;
            const dels = document.createElement('span');
            dels.className = 'qaap-pr-dels';
            dels.textContent = `−${pullRequest.dels}`;
            parts.push(adds, dels);
        }
        stats.append(...parts);
        branches.append(refs, stats);

        header.append(title, byline, branches);
        return header;
    }

    /**
     * The open pull request's navigation row (back · owner/repo #N ↗ · merge). The hub header mounts it in
     * its top row in place of the surface title, so the detail does not spend a second row on it. The element
     * is kept across renders, so a merge-state render updates it wherever it is mounted.
     */
    getTopbar(): HTMLElement {
        return this.topbarEl;
    }

    protected renderTopbar(pullRequest: QaapGithubPullRequestSummary): void {
        const top = this.topbarEl;
        top.className = 'qaap-pr-topbar';
        const back = this.createIconButton(nls.localize('qaap/pullRequests/back', 'Back to pull requests'), 'qaap-pr-icon-button', 'codicon-arrow-left');
        back.addEventListener('click', () => this.host.closePullRequestDetail());
        const crumb = document.createElement('a');
        crumb.className = 'qaap-pr-crumb';
        crumb.href = pullRequest.htmlUrl;
        crumb.target = '_blank';
        crumb.rel = 'noreferrer';
        crumb.title = nls.localize('qaap/pullRequests/openOnGithub', 'Open on GitHub');
        const repoName = document.createElement('span');
        repoName.className = 'qaap-pr-crumb-repo';
        repoName.textContent = `${pullRequest.owner}/${pullRequest.repo}`;
        const number = document.createElement('span');
        number.className = 'qaap-pr-crumb-number';
        number.textContent = `#${pullRequest.number}`;
        const externalIcon = document.createElement('span');
        externalIcon.className = 'codicon codicon-link-external qaap-pr-crumb-external';
        externalIcon.setAttribute('aria-hidden', 'true');
        crumb.append(repoName, number, externalIcon);
        const spacer = document.createElement('span');
        spacer.className = 'qaap-pr-spacer';
        const merge = this.createIconButton(
            this.merged ? nls.localize('qaap/pullRequests/merged', 'Merged') : nls.localize('qaap/pullRequests/merge', 'Merge'),
            'qaap-pr-icon-button qaap-pr-primary-action',
            'codicon-git-merge',
        );
        const mergeLabel = document.createElement('span');
        mergeLabel.className = 'qaap-pr-primary-action-label';
        mergeLabel.textContent = merge.title;
        merge.append(mergeLabel);
        merge.classList.toggle('theia-mod-merged', this.merged);
        merge.disabled = this.merged || this.merging || !this.canMerge(pullRequest);
        merge.addEventListener('click', () => {
            if (!this.merged) {
                this.mergeConfirming = !this.mergeConfirming;
                this.render();
            }
        });
        top.replaceChildren(back, crumb, spacer, merge);
    }

    /** "just now", "14m ago", "3h ago", "2d ago", then the date: short enough for the header byline. */
    protected formatCompactRelativeTime(iso: string): string {
        const then = Date.parse(iso);
        if (!Number.isFinite(then)) {
            return '';
        }
        const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
        if (minutes < 1) {
            return nls.localize('qaap/pullRequests/justNow', 'just now');
        }
        if (minutes < 60) {
            return nls.localize('qaap/pullRequests/minutesAgo', '{0}m ago', String(minutes));
        }
        const hours = Math.round(minutes / 60);
        if (hours < 24) {
            return nls.localize('qaap/pullRequests/hoursAgo', '{0}h ago', String(hours));
        }
        const days = Math.round(hours / 24);
        if (days < 30) {
            return nls.localize('qaap/pullRequests/daysAgo', '{0}d ago', String(days));
        }
        return new Date(then).toLocaleDateString();
    }

    /** Avatar image with an initials fallback (also used when the image fails to load). */
    protected createAvatar(login: string | undefined, url: string | undefined): HTMLElement {
        const avatar = document.createElement('span');
        avatar.className = 'qaap-pr-avatar';
        avatar.textContent = (login ?? '?').slice(0, 1).toUpperCase();
        if (url) {
            const image = document.createElement('img');
            image.alt = '';
            image.loading = 'lazy';
            image.src = url;
            image.addEventListener('error', () => image.remove(), { once: true });
            avatar.append(image);
        }
        return avatar;
    }

    /** Segmented Summary / Timeline / Code, with the checks roll-up on the right. */
    protected createTabBar(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const bar = document.createElement('div');
        bar.className = 'qaap-pr-tabbar';
        const tabs = document.createElement('div');
        tabs.className = 'qaap-pr-tabs';
        tabs.setAttribute('role', 'tablist');
        for (const [id, label] of [
            ['summary', nls.localize('qaap/pullRequests/summary', 'Summary')],
            ['timeline', nls.localize('qaap/pullRequests/timeline', 'Timeline')],
            ['code', nls.localize('qaap/pullRequests/code', 'Code')],
        ] as const) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'qaap-pr-tab';
            tab.textContent = label;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(this.activeTab === id));
            tab.classList.toggle('theia-mod-active', this.activeTab === id);
            tab.addEventListener('click', () => {
                this.activeTab = id;
                this.render();
            });
            tabs.append(tab);
        }
        bar.append(tabs, this.createChecksRollup(pullRequest));
        return bar;
    }

    protected createChecksRollup(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const rollup = document.createElement('span');
        rollup.className = 'qaap-pr-checks-rollup';
        const checks = pullRequest.checks ?? [];
        const icon = document.createElement('span');
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        if (checks.length === 0) {
            icon.className = this.checkIconClass(pullRequest.tests);
            rollup.classList.add(`theia-mod-${pullRequest.tests}`);
            label.textContent = this.checkLabel(pullRequest);
        } else {
            const counts = this.countChecks(checks);
            const tone = counts.failed > 0 ? 'failed' : counts.running > 0 ? 'running' : counts.queued > 0 ? 'queued' : 'passed';
            icon.className = this.checkStateIconClass(tone);
            rollup.classList.add(tone === 'failed' ? 'theia-mod-failing' : tone === 'passed' ? 'theia-mod-passing' : 'theia-mod-pending');
            label.textContent = tone === 'passed'
                ? checks.length === 1
                    ? nls.localize('qaap/pullRequests/checkPassedOne', 'Check passed')
                    : nls.localize('qaap/pullRequests/checksPassed', 'All {0} checks passed', String(checks.length))
                : this.describeCheckCounts(counts, false);
        }
        rollup.append(icon, label);
        return rollup;
    }

    protected checkFailed(check: QaapGithubPullRequestCheck): boolean {
        return check.conclusion === 'failure' || check.conclusion === 'timed_out' || check.conclusion === 'cancelled' || check.conclusion === 'action_required';
    }

    protected checkState(check: QaapGithubPullRequestCheck): PullRequestCheckState {
        if (check.status !== 'completed') {
            return check.status === 'queued' ? 'queued' : 'running';
        }
        return this.checkFailed(check) ? 'failed' : check.conclusion === 'skipped' || check.conclusion === 'neutral' || check.conclusion === 'stale' ? 'skipped' : 'passed';
    }

    protected countChecks(checks: readonly QaapGithubPullRequestCheck[]): Record<PullRequestCheckState, number> {
        const counts: Record<PullRequestCheckState, number> = { failed: 0, running: 0, queued: 0, passed: 0, skipped: 0 };
        for (const check of checks) {
            counts[this.checkState(check)]++;
        }
        return counts;
    }

    /** `1 failing · 2 running · 4 queued`, then what is done when `finished` is asked for. */
    protected describeCheckCounts(counts: Record<PullRequestCheckState, number>, finished: boolean): string {
        const parts: string[] = [];
        const add = (count: number, text: (count: string) => string): void => {
            if (count > 0) {
                parts.push(text(String(count)));
            }
        };
        add(counts.failed, count => nls.localize('qaap/pullRequests/countFailing', '{0} failing', count));
        add(counts.running, count => nls.localize('qaap/pullRequests/countRunning', '{0} running', count));
        add(counts.queued, count => nls.localize('qaap/pullRequests/countQueued', '{0} queued', count));
        if (finished) {
            add(counts.passed, count => nls.localize('qaap/pullRequests/countPassed', '{0} passed', count));
            add(counts.skipped, count => nls.localize('qaap/pullRequests/countSkipped', '{0} skipped', count));
        }
        return parts.join(' · ');
    }

    protected checkStateIconClass(state: PullRequestCheckState): string {
        switch (state) {
            case 'running': return 'codicon codicon-loading codicon-modifier-spin';
            // Waiting for a machine: a dashed ring that turns slowly, so it never reads as work being done.
            case 'queued': return 'qaap-pr-queued-ring';
            case 'failed': return 'codicon codicon-error';
            case 'skipped': return 'codicon codicon-circle-slash';
            default: return 'codicon codicon-pass';
        }
    }

    protected checkStateLabel(check: QaapGithubPullRequestCheck, state: PullRequestCheckState): string {
        switch (state) {
            case 'running': return nls.localize('qaap/pullRequests/checkRunning', 'Running');
            case 'queued': return nls.localize('qaap/pullRequests/checkQueued', 'Queued');
            case 'skipped': return nls.localize('qaap/pullRequests/checkSkipped', 'Skipped');
            case 'failed':
                return check.conclusion === 'cancelled' ? nls.localize('qaap/pullRequests/checkCancelled', 'Cancelled')
                    : check.conclusion === 'timed_out' ? nls.localize('qaap/pullRequests/checkTimedOut', 'Timed out')
                        : check.conclusion === 'action_required' ? nls.localize('qaap/pullRequests/checkActionRequired', 'Needs action')
                            : nls.localize('qaap/pullRequests/checkFailed', 'Failed');
            default: return nls.localize('qaap/pullRequests/checkPassed', 'Passed');
        }
    }

    protected checkIconClass(tests: QaapGithubPullRequestSummary['tests']): string {
        return tests === 'passing' ? 'codicon codicon-pass' : tests === 'failing' ? 'codicon codicon-error'
            : tests === 'pending' ? 'codicon codicon-loading codicon-modifier-spin' : 'codicon codicon-circle-large-outline';
    }

    protected createSummaryView(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const content = document.createElement('div');
        content.className = 'theia-mobile-work-hub-pull-request-detail-content qaap-pr-summary';
        content.append(this.createPeopleRows(pullRequest));
        const edit = this.createIconButton(
            this.descriptionEditing ? nls.localize('qaap/pullRequests/saveDescription', 'Save') : nls.localize('qaap/pullRequests/editDescription', 'Edit'),
            'qaap-pr-icon-button qaap-pr-section-action',
            this.descriptionEditing ? 'codicon-check' : 'codicon-edit',
        );
        edit.addEventListener('click', event => {
            event.stopPropagation();
            this.descriptionExpanded = true;
            if (this.descriptionEditing) {
                void this.saveDescription(pullRequest);
                return;
            }
            this.descriptionEditing = true;
            this.descriptionBaseline = pullRequest.description ?? '';
            this.notice = '';
            this.render();
        });
        // A list entry does not hold the whole text yet: editing it could lose the rest.
        edit.disabled = this.savingDescription || pullRequest.partial === true;
        content.append(this.createCollapsibleSection(
            nls.localize('qaap/pullRequests/description', 'Description'),
            this.descriptionExpanded,
            expanded => {
                this.descriptionExpanded = expanded;
                this.render();
            },
            this.createDescriptionContent(pullRequest),
            edit,
        ));
        content.append(this.createCollapsibleSection(
            nls.localize('qaap/pullRequests/checks', 'Checks'),
            this.checksExpanded,
            expanded => {
                this.checksExpanded = expanded;
                this.render();
            },
            this.createChecksContent(pullRequest),
        ));
        return content;
    }

    /** Reviewers and Labels rows: people / chips, or "None", with a quiet trailing action icon. */
    protected createPeopleRows(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const rows = document.createElement('div');
        rows.className = 'qaap-pr-rows';

        const reviewers = document.createElement('div');
        reviewers.className = 'qaap-pr-row';
        reviewers.append(this.createRowLabel('codicon-person', nls.localize('qaap/pullRequests/reviewers', 'Reviewers')));
        const reviewerValue = document.createElement('div');
        reviewerValue.className = 'qaap-pr-row-value';
        const people = new Map<string, { login: string; avatarUrl?: string; state?: string }>();
        for (const review of pullRequest.reviews ?? []) {
            people.set(review.login, review);
        }
        for (const requested of pullRequest.requestedReviewers ?? []) {
            if (!people.has(requested.login)) {
                people.set(requested.login, requested);
            }
        }
        if (people.size === 0) {
            reviewerValue.append(this.createMuted(nls.localize('qaap/pullRequests/none', 'None')));
        }
        for (const person of people.values()) {
            const chip = document.createElement('span');
            chip.className = 'qaap-pr-person-chip';
            if (person.state) {
                chip.classList.add(`theia-mod-${person.state}`);
                chip.title = person.state.replace('_', ' ');
            }
            chip.append(this.createAvatar(person.login, person.avatarUrl), document.createTextNode(person.login));
            reviewerValue.append(chip);
        }
        const requestReviewer = this.createIconButton(nls.localize('qaap/pullRequests/requestReviewer', 'Request a reviewer'), 'qaap-pr-icon-button qaap-pr-row-action', 'codicon-person-add');
        requestReviewer.addEventListener('click', () => {
            window.open(`${pullRequest.htmlUrl}`, '_blank', 'noopener,noreferrer');
        });
        reviewerValue.append(requestReviewer);
        reviewers.append(reviewerValue);

        const labels = document.createElement('div');
        labels.className = 'qaap-pr-row';
        labels.append(this.createRowLabel('codicon-tag', nls.localize('qaap/pullRequests/labels', 'Labels')));
        const labelValue = document.createElement('div');
        labelValue.className = 'qaap-pr-row-value';
        const labelList = pullRequest.labels ?? [];
        if (labelList.length === 0) {
            labelValue.append(this.createMuted(nls.localize('qaap/pullRequests/none', 'None')));
        }
        for (const label of labelList) {
            const chip = document.createElement('span');
            chip.className = 'qaap-pr-label';
            chip.textContent = label.name;
            if (label.color && /^[0-9a-f]{6}$/i.test(label.color)) {
                chip.style.setProperty('--qaap-pr-label-color', `#${label.color}`);
            }
            labelValue.append(chip);
        }
        const addLabel = this.createIconButton(nls.localize('qaap/pullRequests/editLabels', 'Edit labels'), 'qaap-pr-icon-button qaap-pr-row-action', 'codicon-tag');
        addLabel.addEventListener('click', () => window.open(pullRequest.htmlUrl, '_blank', 'noopener,noreferrer'));
        labelValue.append(addLabel);
        labels.append(labelValue);

        rows.append(reviewers, labels);
        return rows;
    }

    protected createRowLabel(iconClass: string, text: string): HTMLElement {
        const label = document.createElement('span');
        label.className = 'qaap-pr-row-label';
        const icon = document.createElement('span');
        icon.className = `codicon ${iconClass}`;
        icon.setAttribute('aria-hidden', 'true');
        label.append(icon, document.createTextNode(text));
        return label;
    }

    protected createMuted(text: string): HTMLElement {
        const muted = document.createElement('span');
        muted.className = 'qaap-pr-muted';
        muted.textContent = text;
        return muted;
    }

    /** Timeline tab: GitHub's issue timeline (commits, comments, reviews, labels, merges), oldest first. */
    protected createTimelineView(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const events: QaapGithubPullRequestTimelineEvent[] = [
            { kind: 'other', actor: pullRequest.author, actorAvatarUrl: pullRequest.authorAvatarUrl, text: undefined },
            ...(pullRequest.timeline ?? []),
            ...this.unconfirmedTimelineEntries(pullRequest),
        ];
        return QaapPullRequestTimelineView.create({
            events,
            openedCommits: this.openedCommits,
            createAvatar: (login, url) => this.createAvatar(login, url),
            formatTime: iso => this.formatCompactRelativeTime(iso),
        });
    }

    /** What was just published and GitHub's timeline does not list yet. */
    protected unconfirmedTimelineEntries(pullRequest: QaapGithubPullRequestSummary): QaapGithubPullRequestTimelineEvent[] {
        const confirmed = (local: QaapGithubPullRequestTimelineEvent): boolean => (pullRequest.timeline ?? []).some(event =>
            event.kind === local.kind && event.reviewState === local.reviewState && (event.text ?? '') === (local.text ?? '').slice(0, QAAP_GITHUB_TIMELINE_TEXT_LIMIT)
            && Date.parse(event.createdAt ?? '') >= Date.parse(local.createdAt ?? '') - PUBLISHED_CLOCK_SKEW_MS);
        this.localTimelineEntries = this.localTimelineEntries.filter(local => !confirmed(local));
        return this.localTimelineEntries;
    }

    protected async write(request: QaapGithubPullRequestWriteRequest): Promise<void> {
        await (this.host.writePullRequest?.(request) ?? writeQaapGithubPullRequest(request));
    }

    protected isShowing(pullRequest: QaapGithubPullRequestSummary): boolean {
        return `${pullRequest.owner}/${pullRequest.repo}#${pullRequest.number}` === this.renderedPullRequestKey && this.host.pullRequestDetail !== undefined;
    }

    protected async saveDescription(pullRequest: QaapGithubPullRequestSummary): Promise<void> {
        const previousBody = this.descriptionBaseline;
        const body = this.description.trim();
        if (this.savingDescription) {
            return;
        }
        if (body === previousBody.replace(/\r\n/g, '\n').trim()) {
            this.descriptionEditing = false;
            this.descriptionEdited = false;
            this.render();
            return;
        }
        this.savingDescription = true;
        this.notice = nls.localize('qaap/pullRequests/descriptionSaving', 'Saving on GitHub…');
        this.render();
        let failure: string | undefined;
        try {
            await this.write({ action: 'description', owner: pullRequest.owner, repo: pullRequest.repo, number: pullRequest.number, body, previousBody });
        } catch (error) {
            failure = this.describeFailure(error);
        }
        this.savingDescription = false;
        if (!this.isShowing(pullRequest)) {
            return;
        }
        if (failure) {
            // The editor stays open with the text in it.
            this.notice = failure;
            this.render();
            return;
        }
        this.descriptionEditing = false;
        this.notice = nls.localize('qaap/pullRequests/descriptionSaved', 'Description updated.');
        this.render();
        await this.host.reloadPullRequest?.(pullRequest);
    }

    protected describeFailure(error: unknown): string {
        return error instanceof Error && error.message ? error.message : nls.localize('qaap/pullRequests/publishFailed', 'GitHub did not accept it. Try again.');
    }

    protected createDescriptionContent(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const body = document.createElement('div');
        body.className = 'theia-mobile-work-hub-pull-request-description';
        // Edit / Save lives in the section header (pencil); this only renders the text or the editor.
        if (this.descriptionEditing) {
            const textarea = document.createElement('textarea');
            textarea.className = 'theia-mobile-work-hub-pull-request-description-editor';
            textarea.value = this.description;
            textarea.disabled = this.savingDescription;
            textarea.rows = Math.min(20, Math.max(5, this.description.split('\n').length + 1));
            textarea.setAttribute('aria-label', nls.localize('qaap/pullRequests/descriptionEditor', 'Pull request description'));
            textarea.addEventListener('input', () => {
                this.description = textarea.value;
                this.descriptionEdited = true;
            });
            body.append(textarea);
        } else if (!this.description) {
            body.append(this.createMuted(pullRequest.partial
                ? nls.localize('qaap/pullRequests/descriptionLoading', 'Loading…')
                : nls.localize('qaap/pullRequests/noDescription', 'No description.')));
        } else {
            const text = document.createElement('div');
            text.className = 'theia-mobile-work-hub-pull-request-description-text';
            renderGithubMarkdown(text, this.description);
            body.append(text);
        }
        return body;
    }

    /** One row per check run / status: state icon, name (links to its details) and Passed / Failed / Running. */
    protected createChecksContent(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const list = document.createElement('div');
        list.className = 'theia-mobile-work-hub-pull-request-checks qaap-pr-checks';
        const checks = pullRequest.checks ?? [];
        if (checks.length === 0) {
            const row = document.createElement('div');
            row.className = 'qaap-pr-check';
            const icon = document.createElement('span');
            icon.className = `qaap-pr-check-icon ${this.checkIconClass(pullRequest.tests)} theia-mod-${pullRequest.tests}`;
            icon.setAttribute('aria-hidden', 'true');
            const name = document.createElement('span');
            name.className = 'qaap-pr-check-name';
            name.textContent = this.checkLabel(pullRequest);
            row.append(icon, name);
            list.append(row);
            return list;
        }
        const counts = this.countChecks(checks);
        list.append(this.createChecksProgress(counts, checks.length));
        for (const check of [...checks].sort((left, right) => CHECK_STATE_ORDER.indexOf(this.checkState(left)) - CHECK_STATE_ORDER.indexOf(this.checkState(right))
            || left.name.localeCompare(right.name))) {
            const checkState = this.checkState(check);
            // A failed Actions job gets its own log control, so its row is not a link (a button cannot sit inside one).
            const hasLog = checkState === 'failed' && check.jobId !== undefined;
            const row = document.createElement(check.url && !hasLog ? 'a' : 'div');
            row.className = `qaap-pr-check theia-mod-${checkState}`;
            if (check.url && row instanceof HTMLAnchorElement) {
                row.href = check.url;
                row.target = '_blank';
                row.rel = 'noreferrer';
            }
            const icon = document.createElement('span');
            icon.className = `qaap-pr-check-icon ${this.checkStateIconClass(checkState)}`;
            icon.setAttribute('aria-hidden', 'true');
            const text = document.createElement('span');
            text.className = 'qaap-pr-check-text';
            const name = document.createElement('span');
            name.className = 'qaap-pr-check-name';
            name.textContent = check.name;
            name.title = check.name;
            text.append(name);
            // Why it failed, in the check's own words, without opening GitHub.
            const reason = checkState === 'failed' ? check.outputTitle?.trim() : undefined;
            if (reason) {
                const detail = document.createElement('span');
                detail.className = 'qaap-pr-check-detail';
                detail.textContent = reason;
                detail.title = reason;
                text.append(detail);
            }
            const state = document.createElement('span');
            state.className = 'qaap-pr-check-state';
            state.textContent = this.checkStateLabel(check, checkState);
            row.append(icon, text, state);
            list.append(row);
            if (hasLog && check.jobId !== undefined) {
                list.append(this.createCheckLogSection(pullRequest, check, check.jobId));
            }
        }
        for (const runId of this.failedWorkflowRunIds(checks)) {
            list.append(this.createRerunControl(pullRequest, runId));
        }
        return list;
    }

    /** The workflow runs with a failed Actions job, in the order the checks list them. */
    protected failedWorkflowRunIds(checks: readonly QaapGithubPullRequestCheck[]): number[] {
        const runIds = new Set<number>();
        for (const check of checks) {
            if (this.checkFailed(check) && check.workflowRunId !== undefined) {
                runIds.add(check.workflowRunId);
            }
        }
        return [...runIds];
    }

    /** "View log" under a failed job, and the tail of its log once it is open. */
    protected createCheckLogSection(pullRequest: QaapGithubPullRequestSummary, check: QaapGithubPullRequestCheck, jobId: number): HTMLElement {
        const section = document.createElement('div');
        section.className = 'qaap-pr-check-log-section';
        const actions = document.createElement('div');
        actions.className = 'qaap-pr-check-log-actions';
        const open = this.openCheckLogs.has(jobId);
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-pr-check-log-toggle';
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = open
            ? nls.localize('qaap/pullRequests/hideLog', 'Hide log')
            : nls.localize('qaap/pullRequests/viewLog', 'View log');
        toggle.addEventListener('click', () => this.toggleCheckLog(pullRequest, jobId));
        actions.append(toggle);
        if (check.url) {
            const link = document.createElement('a');
            link.className = 'qaap-pr-check-log-link';
            link.href = check.url;
            link.target = '_blank';
            link.rel = 'noreferrer';
            link.textContent = nls.localize('qaap/pullRequests/openOnGithub', 'Open on GitHub');
            actions.append(link);
        }
        section.append(actions);
        if (open) {
            section.append(this.createCheckLogBody(this.checkLogs.get(jobId)));
        }
        return section;
    }

    protected createCheckLogBody(entry: PullRequestCheckLogState | undefined): HTMLElement {
        const body = document.createElement('div');
        body.className = 'qaap-pr-check-log-body';
        if (!entry || entry.status === 'loading') {
            const loading = document.createElement('p');
            loading.className = 'qaap-pr-check-log-note';
            loading.setAttribute('role', 'status');
            loading.textContent = nls.localize('qaap/pullRequests/logLoading', 'Loading the log…');
            body.append(loading);
            return body;
        }
        if (entry.status === 'error') {
            const failure = document.createElement('p');
            failure.className = 'qaap-pr-check-log-error';
            failure.setAttribute('role', 'alert');
            failure.textContent = entry.message;
            body.append(failure);
            return body;
        }
        if (entry.log.truncated) {
            const note = document.createElement('p');
            note.className = 'qaap-pr-check-log-note';
            note.textContent = nls.localize('qaap/pullRequests/logTruncated', 'Showing the last {0} lines.', String(entry.log.lineCount));
            body.append(note);
        }
        if (entry.log.text === '') {
            const empty = document.createElement('p');
            empty.className = 'qaap-pr-check-log-note';
            empty.textContent = nls.localize('qaap/pullRequests/logEmpty', 'The log is empty.');
            body.append(empty);
            return body;
        }
        const pre = document.createElement('pre');
        pre.className = 'qaap-pr-check-log';
        pre.tabIndex = 0;
        pre.textContent = entry.log.text;
        body.append(pre);
        return body;
    }

    /** "Re-run failed jobs" for one workflow run, with its pending, started or refused state. */
    protected createRerunControl(pullRequest: QaapGithubPullRequestSummary, runId: number): HTMLElement {
        const state = this.rerunStates.get(runId);
        const row = document.createElement('div');
        row.className = 'qaap-pr-check-rerun';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-pr-check-rerun-button';
        button.textContent = nls.localize('qaap/pullRequests/rerunFailed', 'Re-run failed jobs');
        button.disabled = state?.status === 'pending';
        button.addEventListener('click', () => { void this.rerunFailedJobs(pullRequest, runId); });
        const status = document.createElement('span');
        status.className = 'qaap-pr-check-rerun-status';
        status.setAttribute('role', 'status');
        if (state?.status === 'pending') {
            status.textContent = nls.localize('qaap/pullRequests/rerunPending', 'Re-running…');
        } else if (state?.status === 'done') {
            status.textContent = nls.localize('qaap/pullRequests/rerunDone', 'Re-run started');
        } else if (state?.status === 'error') {
            status.classList.add('qaap-pr-check-rerun-error');
            status.textContent = nls.localize('qaap/pullRequests/rerunError', 'Could not re-run: {0}', state.message);
        }
        row.append(button, status);
        return row;
    }

    protected toggleCheckLog(pullRequest: QaapGithubPullRequestSummary, jobId: number): void {
        if (this.openCheckLogs.delete(jobId)) {
            this.refreshChecksList();
            return;
        }
        this.openCheckLogs.add(jobId);
        if (this.checkLogs.get(jobId)?.status === 'loaded') {
            this.refreshChecksList();
            return;
        }
        void this.loadCheckLog(pullRequest, jobId);
    }

    protected async loadCheckLog(pullRequest: QaapGithubPullRequestSummary, jobId: number): Promise<void> {
        this.checkLogs.set(jobId, { status: 'loading' });
        this.refreshChecksList();
        try {
            const log = await (this.host.readJobLog?.(pullRequest.owner, pullRequest.repo, jobId)
                ?? fetchQaapGithubActionsJobLog(pullRequest.owner, pullRequest.repo, jobId));
            this.checkLogs.set(jobId, { status: 'loaded', log });
        } catch (error) {
            this.checkLogs.set(jobId, { status: 'error', message: error instanceof Error ? error.message : String(error) });
        }
        this.refreshChecksList();
    }

    protected async rerunFailedJobs(pullRequest: QaapGithubPullRequestSummary, runId: number): Promise<void> {
        if (this.rerunStates.get(runId)?.status === 'pending') {
            return;
        }
        this.rerunStates.set(runId, { status: 'pending' });
        this.refreshChecksList();
        try {
            const request = { owner: pullRequest.owner, repo: pullRequest.repo, runId };
            await (this.host.rerunFailedJobs?.(request) ?? rerunQaapGithubFailedJobs(request));
            this.rerunStates.set(runId, { status: 'done' });
        } catch (error) {
            this.rerunStates.set(runId, { status: 'error', message: error instanceof Error ? error.message : String(error) });
        }
        this.refreshChecksList();
        // The re-run jobs show up as running checks on GitHub; fetch them now rather than at the next poll.
        if (this.rerunStates.get(runId)?.status === 'done') {
            await this.host.reloadPullRequest?.(pullRequest);
        }
    }

    /** Rebuilds only the checks list, so a log or a re-run state changes without moving the text being written. */
    protected refreshChecksList(): void {
        const pullRequest = this.host.pullRequestDetail;
        const root = this.host.scroll.querySelector('.qaap-pr');
        if (!pullRequest || !root) {
            return;
        }
        root.querySelector('.qaap-pr-checks')?.replaceWith(this.createChecksContent(pullRequest));
    }

    /** The counts of every state over a bar with one part per state; the running part moves. */
    protected createChecksProgress(counts: Record<PullRequestCheckState, number>, total: number): HTMLElement {
        const progress = document.createElement('div');
        progress.className = 'qaap-pr-checks-progress';
        const summary = document.createElement('span');
        summary.className = 'qaap-pr-muted';
        summary.textContent = this.describeCheckCounts(counts, true);
        const bar = document.createElement('div');
        bar.className = 'qaap-pr-checks-bar';
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-label', nls.localize('qaap/pullRequests/checksProgress', 'Finished checks'));
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', String(total));
        bar.setAttribute('aria-valuenow', String(total - counts.running - counts.queued));
        for (const state of ['passed', 'failed', 'skipped', 'running', 'queued'] as const) {
            if (counts[state] > 0) {
                const part = document.createElement('span');
                part.className = `theia-mod-${state}`;
                part.style.flexGrow = String(counts[state]);
                bar.append(part);
            }
        }
        progress.append(summary, bar);
        return progress;
    }

    protected disposePopoverListeners(): void {
        this.popoverListenersCleanup?.();
        this.popoverListenersCleanup = undefined;
    }

    protected canSubmitCommentDialog(): boolean {
        if (this.publishing) {
            return false;
        }
        if (this.commentDialogMode === 'review' && this.reviewVerdict === 'approve') {
            return true;
        }
        return this.commentDraft.trim().length > 0;
    }

    /** Publishes the comment or review on GitHub; a refusal keeps the dialog open with the text and says why. */
    protected async submitCommentDialog(): Promise<void> {
        const pullRequest = this.host.pullRequestDetail;
        if (!pullRequest || !this.canSubmitCommentDialog()) {
            return;
        }
        const body = this.commentDraft.trim();
        const review = this.commentDialogMode === 'review';
        const verdict = this.reviewVerdict;
        const target = { owner: pullRequest.owner, repo: pullRequest.repo, number: pullRequest.number, body };
        this.publishing = true;
        this.publishError = '';
        this.render();
        let failure: string | undefined;
        try {
            await this.write(review ? { ...target, action: 'review', verdict } : { ...target, action: 'comment' });
        } catch (error) {
            failure = this.describeFailure(error);
        }
        this.publishing = false;
        if (!this.isShowing(pullRequest)) {
            return;
        }
        if (failure) {
            this.publishError = failure;
            this.commentDialogOpen = true;
            this.pendingCommentFocus = true;
            this.render();
            return;
        }
        this.localTimelineEntries.push({
            kind: review ? 'reviewed' : 'commented',
            actor: nls.localize('qaap/pullRequests/you', 'You'),
            ...(review ? { reviewState: verdict === 'approve' ? 'approved' as const : verdict === 'request_changes' ? 'changes_requested' as const : 'commented' as const } : {}),
            text: body || undefined,
            createdAt: new Date().toISOString(),
        });
        this.notice = !review ? nls.localize('qaap/pullRequests/commentPublished', 'Comment published on GitHub.')
            : verdict === 'approve' ? nls.localize('qaap/pullRequests/reviewApproved', 'Pull request approved on GitHub.')
                : verdict === 'request_changes' ? nls.localize('qaap/pullRequests/reviewChangesRequested', 'Changes requested on GitHub.')
                    : nls.localize('qaap/pullRequests/reviewPublished', 'Review published on GitHub.');
        this.reviewVerdict = 'comment';
        this.commentDraft = '';
        this.commentDialogOpen = false;
        this.render();
        await this.host.reloadPullRequest?.(pullRequest);
    }

    /** Floating bottom-right comment trigger button with an anchored Comment / Review popover dialog. */
    protected createFloatingCommentDock(): HTMLElement {
        const dock = document.createElement('div');
        dock.className = 'qaap-pr-floating-dock';

        const anchor = document.createElement('div');
        anchor.className = 'qaap-pr-floating-anchor';

        if (this.commentDialogOpen) {
            anchor.append(this.createCommentPopover());
            const handleKeyDown = (event: KeyboardEvent): void => {
                if (event.key === 'Escape' && this.commentDialogOpen) {
                    event.preventDefault();
                    this.commentDialogOpen = false;
                    this.render();
                }
            };
            const handlePointerDown = (event: Event): void => {
                if (!this.commentDialogOpen) {
                    return;
                }
                const target = event.target;
                if (target instanceof Node && !anchor.contains(target)) {
                    this.commentDialogOpen = false;
                    this.render();
                }
            };
            document.addEventListener('keydown', handleKeyDown);
            document.addEventListener('pointerdown', handlePointerDown);
            this.popoverListenersCleanup = () => {
                document.removeEventListener('keydown', handleKeyDown);
                document.removeEventListener('pointerdown', handlePointerDown);
            };
        }

        const triggerLabel = this.commentDialogOpen
            ? nls.localize('qaap/pullRequests/closeCommentDialog', 'Close comment dialog')
            : nls.localize('qaap/pullRequests/openCommentDialog', 'Leave a comment or review');
        const fab = document.createElement('button');
        fab.type = 'button';
        fab.className = 'qaap-pr-fab';
        fab.classList.toggle('theia-mod-open', this.commentDialogOpen);
        fab.classList.toggle('theia-mod-has-draft', !this.commentDialogOpen && this.commentDraft.trim().length > 0);
        fab.title = triggerLabel;
        fab.setAttribute('aria-label', triggerLabel);
        fab.setAttribute('aria-haspopup', 'dialog');
        fab.setAttribute('aria-expanded', String(this.commentDialogOpen));
        const fabIcon = document.createElement('span');
        fabIcon.className = 'codicon codicon-comment';
        fabIcon.setAttribute('aria-hidden', 'true');
        fab.append(fabIcon);
        fab.addEventListener('click', () => {
            this.commentDialogOpen = !this.commentDialogOpen;
            this.pendingCommentFocus = this.commentDialogOpen;
            this.render();
        });

        anchor.append(fab);
        dock.append(anchor);
        return dock;
    }

    protected createCommentPopover(): HTMLElement {
        const dialog = document.createElement('div');
        dialog.className = 'qaap-pr-comment-popover';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-label', nls.localize('qaap/pullRequests/commentDialogLabel', 'Comment or review pull request'));

        const head = document.createElement('div');
        head.className = 'qaap-pr-popover-head';

        const tabs = document.createElement('div');
        tabs.className = 'qaap-pr-popover-tabs';
        tabs.setAttribute('role', 'tablist');
        for (const [mode, label] of [
            ['comment', nls.localizeByDefault('Comment')],
            ['review', nls.localizeByDefault('Review')],
        ] as const) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'qaap-pr-popover-tab';
            tab.dataset.mode = mode;
            tab.textContent = label;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(this.commentDialogMode === mode));
            tab.classList.toggle('theia-mod-active', this.commentDialogMode === mode);
            tab.addEventListener('click', () => {
                if (this.commentDialogMode !== mode) {
                    this.commentDialogMode = mode;
                    this.pendingCommentFocus = true;
                    this.render();
                }
            });
            tabs.append(tab);
        }

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'qaap-pr-popover-close';
        const closeLabel = nls.localizeByDefault('Close');
        close.title = closeLabel;
        close.setAttribute('aria-label', closeLabel);
        const closeIcon = document.createElement('span');
        closeIcon.className = 'codicon codicon-close';
        closeIcon.setAttribute('aria-hidden', 'true');
        close.append(closeIcon);
        close.addEventListener('click', () => {
            this.commentDialogOpen = false;
            this.render();
        });
        head.append(tabs, close);

        const textarea = document.createElement('textarea');
        textarea.className = 'qaap-pr-popover-textarea';
        textarea.placeholder = this.commentDialogMode === 'review'
            ? nls.localize('qaap/pullRequests/reviewPlaceholder', 'Leave a review comment')
            : nls.localize('qaap/pullRequests/commentPlaceholder', 'Leave a comment');
        textarea.value = this.commentDraft;
        textarea.rows = 3;
        textarea.disabled = this.publishing;
        textarea.setAttribute('aria-label', textarea.placeholder);

        const submit = document.createElement('button');
        submit.type = 'button';
        submit.className = 'qaap-pr-popover-submit';
        const submitIcon = document.createElement('span');
        submitIcon.className = `codicon ${this.publishing ? 'codicon-loading codicon-modifier-spin' : this.commentDialogMode === 'review' ? 'codicon-check' : 'codicon-send'}`;
        submitIcon.setAttribute('aria-hidden', 'true');
        const submitLabel = document.createElement('span');
        submitLabel.textContent = this.commentDialogMode === 'review'
            ? nls.localize('qaap/pullRequests/submitReview', 'Submit review')
            : nls.localizeByDefault('Comment');
        submit.append(submitIcon, submitLabel);
        const syncSubmitDisabled = (): void => {
            submit.disabled = !this.canSubmitCommentDialog();
        };
        syncSubmitDisabled();
        submit.addEventListener('click', () => void this.submitCommentDialog());

        textarea.addEventListener('input', () => {
            this.commentDraft = textarea.value;
            syncSubmitDisabled();
        });
        textarea.addEventListener('keydown', event => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void this.submitCommentDialog();
            }
        });

        dialog.append(head, textarea);

        if (this.commentDialogMode === 'review') {
            const verdicts = document.createElement('div');
            verdicts.className = 'qaap-pr-popover-verdicts';
            verdicts.setAttribute('role', 'radiogroup');
            verdicts.setAttribute('aria-label', nls.localize('qaap/pullRequests/reviewVerdict', 'Review verdict'));
            const verdictButtons: HTMLButtonElement[] = [];
            for (const [verdict, iconClass, label] of [
                ['approve', 'codicon-pass', nls.localize('qaap/pullRequests/verdictApprove', 'Approve')],
                ['comment', 'codicon-comment', nls.localizeByDefault('Comment')],
                ['request_changes', 'codicon-request-changes', nls.localizeByDefault('Changes')],
            ] as const) {
                const option = document.createElement('button');
                option.type = 'button';
                option.className = `qaap-pr-popover-verdict theia-mod-${verdict}`;
                option.dataset.verdict = verdict;
                option.setAttribute('role', 'radio');
                option.setAttribute('aria-checked', String(this.reviewVerdict === verdict));
                option.classList.toggle('theia-mod-active', this.reviewVerdict === verdict);
                const icon = document.createElement('span');
                icon.className = `codicon ${iconClass}`;
                icon.setAttribute('aria-hidden', 'true');
                const text = document.createElement('span');
                text.textContent = label;
                option.append(icon, text);
                option.addEventListener('click', () => {
                    this.reviewVerdict = verdict;
                    for (const candidate of verdictButtons) {
                        const active = candidate.dataset.verdict === verdict;
                        candidate.classList.toggle('theia-mod-active', active);
                        candidate.setAttribute('aria-checked', String(active));
                    }
                    syncSubmitDisabled();
                });
                verdictButtons.push(option);
                verdicts.append(option);
            }
            dialog.append(verdicts);
        }

        if (this.publishError) {
            const error = document.createElement('p');
            error.className = 'qaap-pr-popover-error';
            error.setAttribute('role', 'alert');
            error.textContent = this.publishError;
            dialog.append(error);
        }

        const actions = document.createElement('div');
        actions.className = 'qaap-pr-popover-actions';
        actions.append(submit);
        dialog.append(actions);
        return dialog;
    }

    protected createCollapsibleSection(
        titleText: string,
        expanded: boolean,
        onToggle: (expanded: boolean) => void,
        content: HTMLElement,
        action?: HTMLElement,
    ): HTMLElement {
        const section = document.createElement('section');
        section.className = 'theia-mobile-work-hub-pull-request-section qaap-pr-section';
        const head = document.createElement('div');
        head.className = 'qaap-pr-section-head';
        const header = document.createElement('button');
        header.type = 'button';
        header.className = 'theia-mobile-work-hub-pull-request-section-header qaap-pr-section-toggle';
        const title = document.createElement('span');
        title.className = 'qaap-pr-section-title';
        title.textContent = titleText;
        const chevron = document.createElement('span');
        chevron.className = `codicon ${expanded ? 'codicon-chevron-down' : 'codicon-chevron-right'}`;
        chevron.setAttribute('aria-hidden', 'true');
        header.append(title, chevron);
        header.setAttribute('aria-expanded', String(expanded));
        header.addEventListener('click', () => onToggle(!expanded));
        head.append(header);
        if (action) {
            head.append(action);
        }
        section.append(head);
        if (expanded) {
            section.append(content);
        }
        return section;
    }

    protected createMergeConfirmation(pullRequest: QaapGithubPullRequestSummary): HTMLElement {
        const confirmation = document.createElement('div');
        confirmation.className = 'theia-mobile-work-hub-pull-request-merge-confirmation';
        const text = document.createElement('span');
        text.textContent = nls.localize('qaap/pullRequests/mergeConfirm', 'Merge this pull request into {0}?', pullRequest.base);
        const cancel = this.createButton(nls.localize('qaap/pullRequests/cancel', 'Cancel'), 'theia-mobile-work-hub-pull-request-cancel-button');
        cancel.addEventListener('click', () => {
            this.mergeConfirming = false;
            this.render();
        });
        const confirm = this.createButton(nls.localize('qaap/pullRequests/confirmMerge', 'Confirm merge'), 'theia-mobile-work-hub-pull-request-confirm-button');
        confirm.disabled = this.merging;
        confirm.addEventListener('click', () => void this.mergePullRequest(pullRequest));
        confirmation.append(text, cancel, confirm);
        return confirmation;
    }

    protected async mergePullRequest(pullRequest: QaapGithubPullRequestSummary): Promise<void> {
        if (this.merging) {
            return;
        }
        this.merging = true;
        this.notice = nls.localize('qaap/pullRequests/merging', 'Merging pull request…');
        this.render();
        try {
            const response = await mergeQaapGithubPullRequest({
                owner: pullRequest.owner,
                repo: pullRequest.repo,
                number: pullRequest.number,
            });
            this.merged = response.merged;
            this.mergeConfirming = false;
            this.notice = response.message || nls.localize('qaap/pullRequests/mergedNotice', 'Pull request merged.');
            if (response.merged) {
                this.host.onPullRequestMerged?.(pullRequest);
            }
            await this.host.refreshInboxPullRequests(undefined, true);
        } catch (error) {
            this.notice = error instanceof Error
                ? error.message
                : nls.localize('qaap/pullRequests/mergeFailed', 'Unable to merge pull request.');
        } finally {
            this.merging = false;
            this.render();
        }
    }

    protected createButton(label: string, className: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.textContent = label;
        return button;
    }

    protected createIconButton(label: string, className: string, iconClass: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `${className} theia-mobile-work-hub-pull-request-icon-button`;
        button.title = label;
        button.setAttribute('aria-label', label);
        const icon = document.createElement('span');
        icon.className = `codicon ${iconClass}`;
        icon.setAttribute('aria-hidden', 'true');
        button.append(icon);
        return button;
    }

    /**
     * Closed PRs cannot be merged, and a partial summary from the all-PRs search does not know its
     * mergeability yet (the detail is still loading), so the merge action waits for it.
     */
    protected canMerge(pullRequest: QaapGithubPullRequestSummary): boolean {
        return pullRequest.mergeable !== false
            && pullRequest.state !== 'closed'
            && pullRequest.state !== 'merged'
            && pullRequest.partial !== true;
    }

    protected stateModifier(pullRequest: QaapGithubPullRequestSummary): 'merged' | 'closed' | 'draft' | 'open' {
        return this.merged || pullRequest.state === 'merged' ? 'merged' : pullRequest.state === 'closed' ? 'closed' : pullRequest.draft ? 'draft' : 'open';
    }

    protected stateIconClass(pullRequest: QaapGithubPullRequestSummary): string {
        switch (this.stateModifier(pullRequest)) {
            case 'merged': return 'codicon-git-merge';
            case 'closed': return 'codicon-git-pull-request-closed';
            case 'draft': return 'codicon-git-pull-request-draft';
            default: return 'codicon-git-pull-request';
        }
    }

    protected stateLabel(pullRequest: QaapGithubPullRequestSummary): string {
        switch (this.stateModifier(pullRequest)) {
            case 'merged': return nls.localize('qaap/pullRequests/badgeMerged', 'Merged');
            case 'closed': return nls.localize('qaap/pullRequests/badgeClosed', 'Closed');
            case 'draft': return nls.localize('qaap/pullRequests/badgeDraft', 'Draft');
            default: return nls.localize('qaap/pullRequests/badgeOpen', 'Open');
        }
    }

    protected checkLabel(pullRequest: QaapGithubPullRequestSummary): string {
        switch (pullRequest.tests) {
            case 'passing': return nls.localize('qaap/pullRequests/checksPassing', 'All checks passing');
            case 'failing': return nls.localize('qaap/pullRequests/checksFailing', 'Checks failing');
            case 'pending': return nls.localize('qaap/pullRequests/checksPending', 'Checks in progress');
            default: return nls.localize('qaap/pullRequests/checksUnknown', 'No CI checks reported');
        }
    }
}
