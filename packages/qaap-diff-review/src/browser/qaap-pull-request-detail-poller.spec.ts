// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    pullRequestRefreshDelay, QAAP_PULL_REQUEST_IDLE_REFRESH_MS, QAAP_PULL_REQUEST_RUNNING_REFRESH_MS, QaapPullRequestDetailPoller,
} from './qaap-pull-request-detail-poller';

describe('QaapPullRequestDetailPoller', () => {

    const pullRequest = (overrides: Partial<QaapGithubPullRequestSummary>): QaapGithubPullRequestSummary => ({ state: 'open', tests: 'unknown', ...overrides } as QaapGithubPullRequestSummary);
    const scope = globalThis as { document?: unknown };
    let originalDocument: unknown;
    let visibility: 'visible' | 'hidden';
    let listeners: Set<() => void>;

    beforeEach(() => {
        originalDocument = scope.document;
        visibility = 'visible';
        listeners = new Set();
        scope.document = {
            get visibilityState(): string { return visibility; },
            addEventListener: (_: string, listener: () => void) => listeners.add(listener),
            removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
        };
    });
    afterEach(() => { scope.document = originalDocument; });

    it('asks sooner while a check runs or waits, and never for a merged or closed pull request', () => {
        expect(pullRequestRefreshDelay(pullRequest({ checks: [{ name: 'a', status: 'queued' }] }))).to.equal(QAAP_PULL_REQUEST_RUNNING_REFRESH_MS);
        expect(pullRequestRefreshDelay(pullRequest({ checks: [{ name: 'a', status: 'completed', conclusion: 'success' }] }))).to.equal(QAAP_PULL_REQUEST_IDLE_REFRESH_MS);
        expect(pullRequestRefreshDelay(pullRequest({ state: 'merged', tests: 'pending' }))).to.equal(undefined);
        expect(pullRequestRefreshDelay(pullRequest({ state: 'closed' }))).to.equal(undefined);
    });

    it('refreshes the open one, keeps going after a failure, and pauses in a hidden page', async () => {
        let current: QaapGithubPullRequestSummary | undefined = pullRequest({ tests: 'pending' });
        let asked = 0;
        class Stepped extends QaapPullRequestDetailPoller {
            step(): Promise<void> { return this.tick(); }
            get armed(): boolean { return this.timer !== undefined; }
        }
        const poller = new Stepped({ current: () => current, refresh: async () => { asked++; throw new Error('offline'); } });
        poller.sync();
        await poller.step();
        expect(asked).to.equal(1);
        expect(poller.armed).to.equal(true);
        visibility = 'hidden';
        await poller.step();
        expect(asked).to.equal(1);
        current = undefined;
        visibility = 'visible';
        await poller.step();
        expect(asked).to.equal(1);
        expect(poller.armed).to.equal(false);
        expect(listeners.size).to.equal(0);
    });
});
