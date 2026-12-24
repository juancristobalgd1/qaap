// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { lookupQaapGithubPullRequest, startGithubOAuth, type QaapGithubPullRequestLookup } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { pullRequestRefreshDelay, QAAP_PULL_REQUEST_RUNNING_REFRESH_MS } from '@theia/qaap-diff-review/lib/browser/qaap-pull-request-detail-poller';
import { MobileProjectsPullRequestDetailUi, type MobileProjectsPullRequestDetailHost } from '@theia/qaap-diff-review/lib/browser/mobile-projects-pull-request-detail-ui';
import { HubEmptyStateDom } from './mobile-projects-hub-empty-state-dom';
import {
    pullRequestDisplayState,
    isQaapWorkHubPinnedPullRequestTarget,
    qaapWorkHubPullRequestTargetKey,
    type QaapWorkHubPullRequestTarget,
} from './qaap-work-hub-aux-pull-request-model';

/** How often an open or draft pull request is re-read while the view and the document are visible. */
export const QAAP_WORK_HUB_AUX_PULL_REQUEST_REFRESH_MS = 60_000;

/** Least time between automatic fetches of the same target (opening, visibility, polling). Try again is not automatic. */
export const QAAP_WORK_HUB_AUX_PULL_REQUEST_MIN_AUTO_GAP_MS = 15_000;

export interface QaapWorkHubAuxPullRequestWatchAction {
    readonly watching: boolean;
    readonly onToggle: () => Promise<void>;
}

export interface QaapWorkHubAuxPullRequestViewOptions {
    readonly lookup?: (target: QaapWorkHubPullRequestTarget) => Promise<QaapGithubPullRequestLookup>;
    /** Opens a GitHub page. Defaults to a new browser tab, which is the external browser on desktop. */
    readonly openExternal?: (url: string) => void;
    readonly startSignIn?: () => void;
    /** Optional Watch / Stop watching action for the open task's pull request. */
    readonly resolveWatchAction?: (pr: QaapGithubPullRequestSummary) => QaapWorkHubAuxPullRequestWatchAction | undefined;
    readonly refreshMs?: number;
    readonly minAutoGapMs?: number;
}

/**
 * The "Pull request" view of the desktop Work Hub right panel: the pull request of the task or project
 * the panel follows, with its checks, review state and recent comments.
 *
 * It fetches when it opens on a target, when the target really changes (owner, repo, number, branch and scope)
 * and on "Try again". It polls every `refreshMs` only while the pull request is open or draft and both the panel
 * and the document are visible. Without a session, without a pull request, or for merged, closed or failed
 * answers there is no timer. A fetch in flight for the same target is never duplicated, and automatic fetches of
 * the same target are at least `minAutoGapMs` apart. It never listens to the replica or transcript buses.
 * The last answer stays on screen during a refresh.
 */
export class QaapWorkHubAuxPullRequestView implements Disposable {
    readonly element: HTMLElement;

    protected readonly scroll: HTMLElement;
    protected readonly lookup: (target: QaapWorkHubPullRequestTarget) => Promise<QaapGithubPullRequestLookup>;
    protected readonly openExternal: (url: string) => void;
    protected readonly startSignIn: () => void;
    protected readonly resolveWatchAction: ((pr: QaapGithubPullRequestSummary) => QaapWorkHubAuxPullRequestWatchAction | undefined) | undefined;
    protected readonly refreshMs: number;
    protected readonly minAutoGapMs: number;

    protected target: QaapWorkHubPullRequestTarget | undefined;
    /** The open project's name, for the empty state of a project that has no pull request target. */
    protected projectName: string | undefined;
    /** Leaves a specific pull request for the branch's one. Set only while that is possible. */
    protected onBackToBranch: (() => void) | undefined;
    protected key: string | undefined;
    protected result: QaapGithubPullRequestLookup | undefined;
    protected loading = false;
    /** The target key of the lookup in flight: the same target is never looked up twice at once. */
    protected inFlightKey: string | undefined;
    /** Bumped on every target change and every load, so a superseded answer is dropped. */
    protected sequence = 0;
    /** The target key and time of the last attempt, which spaces out automatic fetches. */
    protected lastAttemptKey: string | undefined;
    protected lastAttemptAt = 0;
    /** Whether the panel shows this view. The poll runs only while it is true. */
    protected visible = false;
    protected timer: number | undefined;
    /**
     * The found pull request is drawn by the same detail surface as the Pull requests section (header, Summary /
     * Timeline / Code tabs, checks, comments, merge), kept across refreshes so the open tab survives a poll.
     */
    protected detailUi: MobileProjectsPullRequestDetailUi | undefined;
    protected detailHost: MobileProjectsPullRequestDetailHost | undefined;
    protected detailElement: HTMLElement | undefined;
    protected readonly onVisibilityChange = (): void => {
        if (this.element.ownerDocument.hidden) {
            this.clearTimer();
            return;
        }
        if (this.visible && this.target && this.isPollable()) {
            this.requestLoad(false);
        }
        this.updatePolling();
    };

    constructor(options: QaapWorkHubAuxPullRequestViewOptions = {}) {
        this.lookup = options.lookup ?? (target => lookupQaapGithubPullRequest({
            owner: target.owner,
            repo: target.repo,
            number: target.number,
            branch: target.branch,
        }));
        this.openExternal = options.openExternal ?? (url => {
            window.open(url, '_blank', 'noopener,noreferrer');
        });
        this.startSignIn = options.startSignIn ?? startGithubOAuth;
        this.resolveWatchAction = options.resolveWatchAction;
        this.refreshMs = options.refreshMs ?? QAAP_WORK_HUB_AUX_PULL_REQUEST_REFRESH_MS;
        this.minAutoGapMs = options.minAutoGapMs ?? QAAP_WORK_HUB_AUX_PULL_REQUEST_MIN_AUTO_GAP_MS;

        this.element = document.createElement('section');
        this.element.className = 'qaap-work-hub-aux-pr';
        this.element.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pullRequest', 'Pull request'));
        this.element.hidden = true;
        this.scroll = document.createElement('div');
        this.scroll.className = 'qaap-work-hub-aux-pr-scroll';
        this.element.append(this.scroll);
        this.element.ownerDocument.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    /**
     * Follows `target` while the view is `visible`. A changed target clears the last answer and loads the new
     * one; a visible view starts its refresh timer; a hidden one stops it.
     */
    /** The open project's name; with no target it says the project has no pull request instead of "No project open". */
    setProjectName(name: string | undefined): void {
        this.projectName = name?.trim() || undefined;
    }

    sync(target: QaapWorkHubPullRequestTarget | undefined, visible: boolean, onBackToBranch?: () => void): void {
        this.onBackToBranch = onBackToBranch;
        const key = target ? qaapWorkHubPullRequestTargetKey(target) : undefined;
        this.target = target;
        if (key !== this.key) {
            // The key compares identity, so a new target object for the same pull request is not a change.
            this.key = key;
            this.result = undefined;
            this.loading = false;
            this.inFlightKey = undefined;
            this.sequence++;
        }
        this.visible = visible && !!target;
        if (this.visible && !this.result) {
            this.requestLoad(false);
        }
        this.updatePolling();
        this.render();
    }

    /** Stops following the target and its timer. The last answer stays until the target changes. */
    stop(): void {
        this.visible = false;
        this.clearTimer();
    }

    protected clearTimer(): void {
        if (this.timer !== undefined) {
            this.view().clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    /** Polls only an open or draft pull request, and only while the panel and the document are visible. */
    protected updatePolling(): void {
        if (this.visible && this.target && !this.element.ownerDocument.hidden && this.isPollable()) {
            this.startRefresh();
        } else {
            this.clearTimer();
        }
    }

    protected refreshDelay(): number {
        const pullRequest = this.result?.kind === 'found' ? this.result.pullRequest : undefined;
        return Math.min(this.refreshMs, pullRequest && pullRequestRefreshDelay(pullRequest) || this.refreshMs);
    }

    protected isPollable(): boolean {
        if (this.result?.kind !== 'found') {
            return false;
        }
        const state = pullRequestDisplayState(this.result.pullRequest);
        return state === 'open' || state === 'draft';
    }

    dispose(): void {
        this.stop();
        this.element.ownerDocument.removeEventListener('visibilitychange', this.onVisibilityChange);
        this.element.remove();
    }

    protected view(): Window {
        return this.element.ownerDocument.defaultView ?? window;
    }

    protected startRefresh(): void {
        if (this.timer !== undefined) {
            return;
        }
        this.timer = this.view().setInterval(() => {
            if (!this.visible || this.element.ownerDocument.hidden || !this.isPollable()) {
                this.updatePolling();
                return;
            }
            // A running check is asked for sooner than an idle pull request.
            if (Date.now() - this.lastAttemptAt >= this.refreshDelay() - 1000) {
                this.requestLoad(false);
            }
        }, Math.min(this.refreshMs, QAAP_PULL_REQUEST_RUNNING_REFRESH_MS));
    }

    /**
     * Starts a lookup for the current target. A lookup already in flight for the same target is never duplicated,
     * and an automatic lookup waits `minAutoGapMs` after the previous attempt for that target. Try again is manual.
     */
    protected requestLoad(manual: boolean): void {
        if (!this.target || this.key === undefined) {
            return;
        }
        if (this.loading && this.inFlightKey === this.key) {
            return;
        }
        if (!manual && this.lastAttemptKey === this.key && Date.now() - this.lastAttemptAt < this.minAutoGapMs) {
            return;
        }
        void this.load();
    }

    protected async load(): Promise<void> {
        const target = this.target;
        const key = this.key;
        if (!target || key === undefined) {
            return;
        }
        const sequence = ++this.sequence;
        this.loading = true;
        this.inFlightKey = key;
        this.lastAttemptKey = key;
        this.lastAttemptAt = Date.now();
        this.render();
        let result: QaapGithubPullRequestLookup;
        try {
            result = await this.lookup(target);
        } catch {
            result = { kind: 'error', message: nls.localize('qaap/workHubAuxPanel/prLoadFailed', 'Could not load the pull request.') };
        }
        if (sequence !== this.sequence) {
            return;
        }
        this.loading = false;
        this.inFlightKey = undefined;
        this.result = result;
        this.updatePolling();
        this.render();
    }

    protected render(): void {
        // The full detail names its pull request in its own top row (owner/repo #N and the back arrow).
        const banner = this.result?.kind === 'found' ? undefined : this.createPinnedBanner();
        const content = banner ? [banner, this.buildContent()] : [this.buildContent()];
        // The detail element is the same across refreshes: taking it out and back would lose where the reader had scrolled to.
        if (content.length !== this.scroll.childNodes.length || content.some((node, index) => node !== this.scroll.childNodes[index])) {
            this.scroll.replaceChildren(...content);
        }
    }

    /** The "specific pull request" mode: says which one is shown and offers the way back to the branch's. */
    protected createPinnedBanner(): HTMLElement | undefined {
        const target = this.target;
        if (!target || !isQaapWorkHubPinnedPullRequestTarget(target)) {
            return undefined;
        }
        const banner = document.createElement('div');
        banner.className = 'qaap-work-hub-aux-pr-pinned';
        const label = document.createElement('span');
        label.className = 'qaap-work-hub-aux-pr-pinned-label';
        label.textContent = nls.localize('qaap/workHubAuxPanel/prPinned', 'Showing {0}/{1}#{2}', target.owner, target.repo, target.number ?? '');
        banner.append(label);
        const back = this.onBackToBranch;
        if (back) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'qaap-work-hub-aux-pr-back';
            button.textContent = nls.localize('qaap/workHubAuxPanel/prBackToBranch', 'Back to the branch pull request');
            button.addEventListener('click', () => back());
            banner.append(button);
        }
        return banner;
    }

    protected buildContent(): HTMLElement {
        const target = this.target;
        if (!target && this.projectName) {
            return HubEmptyStateDom.createEmptyState({
                icon: 'codicon-git-pull-request',
                title: nls.localize('qaap/workHubAuxPanel/prNoRepo', 'No pull request for {0}', this.projectName),
                hint: nls.localize('qaap/workHubAuxPanel/prNoRepoHint', 'This project is not linked to a GitHub repository, so it has no pull request yet.'),
            });
        }
        if (!target) {
            return HubEmptyStateDom.createEmptyState({
                icon: 'codicon-git-pull-request',
                title: nls.localize('qaap/workHubAuxPanel/prNoProject', 'No project open'),
                hint: nls.localize('qaap/workHubAuxPanel/prNoProjectHint', 'Open a project to see its pull request.'),
            });
        }
        if (!this.result) {
            return this.createSkeleton();
        }
        const result = this.result;
        switch (result.kind) {
            case 'found':
                return this.createDetail(result.pullRequest);
            case 'none':
                if (isQaapWorkHubPinnedPullRequestTarget(target)) {
                    return HubEmptyStateDom.createEmptyState({
                        icon: 'codicon-git-pull-request',
                        title: nls.localize('qaap/workHubAuxPanel/prNotFound', 'Pull request not found'),
                        hint: nls.localize('qaap/workHubAuxPanel/prNotFoundHint', '{0}/{1}#{2} does not exist or is not visible to you.', target.owner, target.repo, target.number ?? ''),
                    });
                }
                return HubEmptyStateDom.createEmptyState({
                    icon: 'codicon-git-pull-request',
                    title: nls.localize('qaap/workHubAuxPanel/prNone', 'No pull request for this branch'),
                    hint: target.branch
                        ? nls.localize('qaap/workHubAuxPanel/prNoneHint', 'Branch {0} has no pull request yet.', target.branch)
                        : nls.localize('qaap/workHubAuxPanel/prNoneHintPlain', 'This branch has no pull request yet.'),
                });
            case 'signed-out':
                return HubEmptyStateDom.createEmptyState({
                    icon: 'codicon-github',
                    title: nls.localize('qaap/workHubAuxPanel/prConnect', 'Connect GitHub'),
                    hint: nls.localize('qaap/workHubAuxPanel/prConnectHint', 'Sign in with GitHub to see the pull request for this branch.'),
                    action: { label: nls.localize('qaap/workHubAuxPanel/prConnectAction', 'Connect GitHub'), onClick: () => this.startSignIn() },
                });
            case 'error':
            default:
                return HubEmptyStateDom.createEmptyState({
                    icon: 'codicon-error',
                    title: nls.localize('qaap/workHubAuxPanel/prErrorTitle', 'Could not load the pull request'),
                    hint: result.kind === 'error' ? result.message : '',
                    action: { label: nls.localize('qaap/workHubAuxPanel/prRetry', 'Try again'), onClick: () => this.requestLoad(true) },
                });
        }
    }

    protected createSkeleton(): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-work-hub-aux-pr-skeleton';
        box.setAttribute('aria-busy', 'true');
        box.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/prLoading', 'Loading the pull request…'));
        for (const width of ['60%', '90%', '40%', '75%']) {
            const line = document.createElement('div');
            line.className = 'q-skeleton q-skeleton-text qaap-work-hub-aux-pr-skeleton-line';
            line.style.width = width;
            box.append(line);
        }
        return box;
    }

    protected createDetail(pr: QaapGithubPullRequestSummary): HTMLElement {
        const { ui, host, element } = this.ensureDetailSurface();
        host.pullRequestDetail = pr;
        ui.refresh();
        // Back leaves a specific pull request for the branch's one; with nothing to go back to, it is hidden.
        element.classList.toggle('qaap-mod-no-back', !this.onBackToBranch);
        const footer = element.querySelector(':scope > .qaap-work-hub-aux-pr-footer');
        const watch = this.createWatchFooter(pr);
        if (footer) {
            footer.remove();
        }
        if (watch) {
            element.append(watch);
        }
        return element;
    }

    protected ensureDetailSurface(): { ui: MobileProjectsPullRequestDetailUi; host: MobileProjectsPullRequestDetailHost; element: HTMLElement } {
        if (this.detailUi && this.detailHost && this.detailElement) {
            return { ui: this.detailUi, host: this.detailHost, element: this.detailElement };
        }
        const element = document.createElement('div');
        element.className = 'qaap-work-hub-aux-pr-full';
        const scroll = document.createElement('div');
        scroll.className = 'qaap-work-hub-aux-pr-full-scroll';
        const host: MobileProjectsPullRequestDetailHost = {
            pullRequestDetail: undefined,
            inboxPullRequests: [],
            inboxPullRequestsLoading: false,
            inboxPullRequestsLoaded: true,
            inboxGithubSignedIn: true,
            scroll,
            closePullRequestDetail: () => this.onBackToBranch?.(),
            refreshInboxPullRequests: async () => this.requestLoad(true),
            onPullRequestMerged: () => this.requestLoad(true),
            reloadPullRequest: async () => this.requestLoad(true),
        };
        const ui = new MobileProjectsPullRequestDetailUi(host);
        element.append(ui.getTopbar(), scroll);
        this.detailUi = ui;
        this.detailHost = host;
        this.detailElement = element;
        return { ui, host, element };
    }

    /** Watch / Stop watching for an open or draft task pull request, under the detail. */
    protected createWatchFooter(pr: QaapGithubPullRequestSummary): HTMLElement | undefined {
        const state = pullRequestDisplayState(pr);
        const watchAction = (state === 'open' || state === 'draft') ? this.resolveWatchAction?.(pr) : undefined;
        if (!watchAction) {
            return undefined;
        }
        const footer = document.createElement('footer');
        footer.className = 'qaap-work-hub-aux-pr-footer';
        const watchBtn = document.createElement('button');
        watchBtn.type = 'button';
        watchBtn.className = 'qaap-work-hub-aux-pr-open qaap-work-hub-aux-pr-watch';
        watchBtn.textContent = watchAction.watching
            ? nls.localize('qaap/prWatch/stopWatching', 'Stop watching')
            : nls.localizeByDefault('Watch');
        watchBtn.addEventListener('click', () => {
            if (watchBtn.disabled) {
                return;
            }
            watchBtn.disabled = true;
            void watchAction.onToggle().then(() => {
                this.render();
            }, (error: unknown) => {
                watchBtn.disabled = false;
                const message = error instanceof Error && error.message ? error.message : String(error);
                MobileSnackbar.show(message, { kind: 'warning' });
            });
        });
        footer.append(watchBtn);
        return footer;
    }
}
