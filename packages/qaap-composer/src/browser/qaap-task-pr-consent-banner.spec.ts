// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import {
    resetTaskPullRequestConsentAnswers,
    syncTaskPullRequestConsentBanner,
    TASK_PR_CONSENT_BANNER_CLASS,
    taskPullRequestConsentPending,
} from './qaap-task-pr-consent-banner';

describe('qaap-task-pr-consent-banner', () => {

    let disableJSDOM: (() => void) | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        resetTaskPullRequestConsentAnswers();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const awaiting: QaapTaskPullRequest = { owner: 'acme', repo: 'demo', branch: 'qaap/task/t1', state: 'awaiting-consent', updatedAt: 1 };

    function mountComposer(): HTMLElement {
        const shell = document.createElement('div');
        const column = document.createElement('div');
        column.className = 'theia-mobile-projects-sticky-composer-column';
        shell.append(column);
        document.body.append(shell);
        return column;
    }

    const banner = (): HTMLElement | null => document.querySelector(`.${TASK_PR_CONSENT_BANNER_CLASS}`);
    const buttons = (): HTMLButtonElement[] => Array.from(banner()?.querySelectorAll('button') ?? []);
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    it('is pending only while the task PR awaits consent and "Create PR when done" is on', () => {
        expect(taskPullRequestConsentPending({ taskPullRequest: awaiting })).to.equal(true);
        expect(taskPullRequestConsentPending({ taskPullRequest: awaiting, taskPullRequestEnabled: false })).to.equal(false);
        expect(taskPullRequestConsentPending({ taskPullRequest: { ...awaiting, state: 'open' } })).to.equal(false);
        expect(taskPullRequestConsentPending({})).to.equal(false);
    });

    it('asks the question above the composer with Allow and Not now buttons', () => {
        const column = mountComposer();
        syncTaskPullRequestConsentBanner({ anchor: column, summary: { id: 't1', taskPullRequest: awaiting }, respond: async () => undefined });
        expect(banner()?.nextElementSibling).to.equal(column);
        expect(banner()?.textContent).to.contain('Create a pull request for this task on acme/demo?');
        expect(buttons().map(button => button.textContent)).to.deep.equal(['Create PR & watch CI', 'Not now']);
        // Idempotent: a refresh keeps the same element.
        const first = banner();
        syncTaskPullRequestConsentBanner({ anchor: column, summary: { id: 't1', taskPullRequest: awaiting }, respond: async () => undefined });
        expect(banner()).to.equal(first);
    });

    it('Allow answers the consent request, removes the banner and does not ask again on the next refresh', async () => {
        const column = mountComposer();
        const answers: boolean[] = [];
        const input = { anchor: column, summary: { id: 't1', taskPullRequest: awaiting }, respond: async (allow: boolean) => { answers.push(allow); } };
        syncTaskPullRequestConsentBanner(input);
        buttons()[0].click();
        expect(buttons().every(button => button.disabled)).to.equal(true);
        await settle();
        expect(answers).to.deep.equal([true]);
        expect(banner()).to.equal(null);
        // The server answers Allow with the conversation from before the PR sync: still awaiting consent.
        syncTaskPullRequestConsentBanner(input);
        expect(banner()).to.equal(null);
        // Once the conversation stops waiting, a later question is asked again.
        syncTaskPullRequestConsentBanner({ ...input, summary: { id: 't1', taskPullRequest: { ...awaiting, state: 'open' } } });
        syncTaskPullRequestConsentBanner(input);
        expect(banner()).to.not.equal(null);
    });

    it('Not now answers false', async () => {
        const column = mountComposer();
        const answers: boolean[] = [];
        syncTaskPullRequestConsentBanner({ anchor: column, summary: { id: 't1', taskPullRequest: awaiting }, respond: async allow => { answers.push(allow); } });
        buttons()[1].click();
        await settle();
        expect(answers).to.deep.equal([false]);
    });

    it('keeps the question answerable when the request fails', async () => {
        const column = mountComposer();
        syncTaskPullRequestConsentBanner({ anchor: column, summary: { id: 't1', taskPullRequest: awaiting }, respond: () => Promise.reject(new Error('offline')) });
        buttons()[0].click();
        await settle();
        expect(banner()).to.not.equal(null);
        expect(buttons().every(button => !button.disabled)).to.equal(true);
    });

    it('removes the banner when the question was answered elsewhere (task card menu)', () => {
        const column = mountComposer();
        syncTaskPullRequestConsentBanner({ anchor: column, summary: { id: 't1', taskPullRequest: awaiting }, respond: async () => undefined });
        syncTaskPullRequestConsentBanner({ anchor: column, summary: { id: 't1', taskPullRequest: awaiting, taskPullRequestEnabled: false }, respond: async () => undefined });
        expect(banner()).to.equal(null);
    });
});
