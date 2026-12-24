// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

/** While a check runs the reader is waiting for it; the rest of a pull request changes slowly. */
export const QAAP_PULL_REQUEST_RUNNING_REFRESH_MS = 20_000;
export const QAAP_PULL_REQUEST_IDLE_REFRESH_MS = 60_000;

/** How long an open pull request may stay on screen before it is asked for again; `undefined` once it is merged or closed. */
export function pullRequestRefreshDelay(pullRequest: QaapGithubPullRequestSummary): number | undefined {
    if (pullRequest.state === 'merged' || pullRequest.state === 'closed') {
        return undefined;
    }
    const running = pullRequest.checks ? pullRequest.checks.some(check => check.status !== 'completed') : pullRequest.tests === 'pending';
    return running ? QAAP_PULL_REQUEST_RUNNING_REFRESH_MS : QAAP_PULL_REQUEST_IDLE_REFRESH_MS;
}

export interface QaapPullRequestDetailPollerOptions {
    /** The pull request on screen; `undefined` while none is. */
    readonly current: () => QaapGithubPullRequestSummary | undefined;
    readonly refresh: (pullRequest: QaapGithubPullRequestSummary) => Promise<void>;
}

/** Keeps the open pull request current: its checks move on without closing and opening it again. Pauses in a hidden page. */
export class QaapPullRequestDetailPoller {

    protected timer: ReturnType<typeof setTimeout> | undefined;
    protected dueAt = 0;
    protected refreshing = false;
    protected listening = false;

    constructor(protected readonly options: QaapPullRequestDetailPollerOptions) { }

    /** Call when a pull request opens or closes, and when its data changed. */
    sync(): void {
        this.stop();
        const pullRequest = this.options.current();
        const delay = pullRequest && pullRequestRefreshDelay(pullRequest);
        if (delay === undefined) {
            return;
        }
        this.dueAt = Date.now() + delay;
        this.timer = setTimeout(() => void this.tick(), delay);
        this.listening = true;
        document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    stop(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.listening) {
            this.listening = false;
            document.removeEventListener('visibilitychange', this.onVisibilityChange);
        }
    }

    /** A page back in front shows the state of now, not the one it had when it was hidden. */
    protected readonly onVisibilityChange = (): void => {
        if (document.visibilityState !== 'hidden' && Date.now() >= this.dueAt) {
            void this.tick();
        }
    };

    protected async tick(): Promise<void> {
        const pullRequest = this.options.current();
        if (!pullRequest) {
            this.stop();
            return;
        }
        if (this.refreshing || document.visibilityState === 'hidden') {
            return;
        }
        this.refreshing = true;
        try {
            await this.options.refresh(pullRequest);
        } catch {
            /* the shown state stays; the next turn asks again */
        } finally {
            this.refreshing = false;
        }
        this.sync();
    }
}
