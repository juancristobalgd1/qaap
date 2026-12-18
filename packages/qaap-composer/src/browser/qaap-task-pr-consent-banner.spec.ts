// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import {
    createTaskPullRequestConsentButton,
    resetTaskPullRequestConsentAnswers,
    resolveTaskPullRequestConsentAction,
    TASK_PR_CONSENT_BANNER_CLASS,
    taskPullRequestConsentPending,
    taskPullRequestConsentQuestion,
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

    function menuButton(): HTMLElement {
        const button = document.createElement('button');
        document.body.append(button);
        return button;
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

    it('offers a menu action for the repository and adds nothing to the page until selected', () => {
        const action = resolveTaskPullRequestConsentAction({ summary: { id: 't1', taskPullRequest: awaiting }, respond: async () => undefined });
        expect(action?.repository).to.equal('acme/demo');
        expect(action?.key).to.equal('t1|acme/demo');
        expect(banner()).to.equal(null);
        expect(resolveTaskPullRequestConsentAction({ summary: { id: 't1', taskPullRequest: { ...awaiting, state: 'open' } }, respond: async () => undefined }))
            .to.equal(undefined);
    });

    it('selecting it opens the confirmation for that repository, once', () => {
        const action = resolveTaskPullRequestConsentAction({ summary: { id: 't1', taskPullRequest: awaiting }, respond: async () => undefined })!;
        action.onSelect(menuButton());
        expect(banner()?.getAttribute('popover')).to.equal('auto');
        expect(banner()?.textContent).to.contain('Create a pull request for this task on acme/demo?');
        expect(buttons().map(button => button.textContent)).to.deep.equal(['Create PR & watch CI', 'Not now']);
        action.onSelect(menuButton());
        expect(document.querySelectorAll(`.${TASK_PR_CONSENT_BANNER_CLASS}`)).to.have.length(1);
    });

    it('Allow answers the consent request, closes and is not offered again on the next refresh', async () => {
        const answers: boolean[] = [];
        const input = { summary: { id: 't1', taskPullRequest: awaiting }, respond: async (allow: boolean) => { answers.push(allow); } };
        resolveTaskPullRequestConsentAction(input)!.onSelect(menuButton());
        buttons()[0].click();
        expect(buttons().every(button => button.disabled)).to.equal(true);
        await settle();
        expect(answers).to.deep.equal([true]);
        expect(banner()).to.equal(null);
        // The server answers Allow with the conversation from before the PR sync: still awaiting consent.
        expect(resolveTaskPullRequestConsentAction(input)).to.equal(undefined);
        // Once the conversation stops waiting, a later question is offered again.
        resolveTaskPullRequestConsentAction({ ...input, summary: { id: 't1', taskPullRequest: { ...awaiting, state: 'open' } } });
        expect(resolveTaskPullRequestConsentAction(input)).to.not.equal(undefined);
    });

    it('Not now answers false', async () => {
        const answers: boolean[] = [];
        resolveTaskPullRequestConsentAction({ summary: { id: 't1', taskPullRequest: awaiting }, respond: async (allow: boolean) => { answers.push(allow); } })!
            .onSelect(menuButton());
        buttons()[1].click();
        await settle();
        expect(answers).to.deep.equal([false]);
    });

    it('keeps the question answerable when the request fails', async () => {
        resolveTaskPullRequestConsentAction({ summary: { id: 't1', taskPullRequest: awaiting }, respond: () => Promise.reject(new Error('offline')) })!
            .onSelect(menuButton());
        buttons()[0].click();
        await settle();
        expect(banner()).to.not.equal(null);
        expect(buttons().every(button => !button.disabled)).to.equal(true);
    });

    it('the composer card answers through the same respond path and is not offered again', async () => {
        const answers: boolean[] = [];
        const input = { summary: { id: 't1', taskPullRequest: awaiting }, respond: async (allow: boolean) => { answers.push(allow); } };
        await resolveTaskPullRequestConsentAction(input)!.respond(false);
        expect(answers).to.deep.equal([false]);
        expect(resolveTaskPullRequestConsentAction(input)).to.equal(undefined);
    });

    it('the card and the confirmation share the consent button labels', () => {
        const primary = createTaskPullRequestConsentButton(document, true, 'acme/demo');
        const notNow = createTaskPullRequestConsentButton(document, false, 'acme/demo');
        expect(primary.textContent).to.equal('Create PR & watch CI');
        expect(primary.classList.contains('theia-mod-primary')).to.equal(true);
        expect(notNow.textContent).to.equal('Not now');
        expect(notNow.classList.contains('theia-mod-primary')).to.equal(false);
        expect(taskPullRequestConsentQuestion('acme/demo')).to.equal('Create a pull request for this task on acme/demo?');
    });

    it('is not offered when the question was answered elsewhere (task card menu)', () => {
        expect(resolveTaskPullRequestConsentAction({ summary: { id: 't1', taskPullRequest: awaiting, taskPullRequestEnabled: false }, respond: async () => undefined }))
            .to.equal(undefined);
    });
});
