// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { resetTaskPullRequestConsentAnswers, resolveTaskPullRequestConsentAction, taskPullRequestConsentPending, type TaskPullRequestConsentScope } from './qaap-task-pr-consent';

describe('qaap-task-pr-consent', () => {

    afterEach(() => resetTaskPullRequestConsentAnswers());

    const awaiting: QaapTaskPullRequest = { owner: 'acme', repo: 'demo', branch: 'qaap/task/t1', state: 'awaiting-consent', updatedAt: 1 };

    it('is pending only while the task PR awaits consent and "Create PR when done" is on', () => {
        expect(taskPullRequestConsentPending({ taskPullRequest: awaiting })).to.equal(true);
        expect(taskPullRequestConsentPending({ taskPullRequest: awaiting, taskPullRequestEnabled: false })).to.equal(false);
        expect(taskPullRequestConsentPending({ taskPullRequest: { ...awaiting, state: 'open' } })).to.equal(false);
        expect(taskPullRequestConsentPending({})).to.equal(false);
    });

    it('allows this task or the whole repository, and is not offered again on the next refresh', async () => {
        for (const scope of ['task', 'repository'] as const) {
            const answers: TaskPullRequestConsentScope[] = [];
            const input = { summary: { id: scope, taskPullRequest: awaiting }, allow: async (allowed: TaskPullRequestConsentScope) => { answers.push(allowed); } };
            const action = resolveTaskPullRequestConsentAction(input)!;
            expect(action).to.include({ repository: 'acme/demo', key: `${scope}|acme/demo` });
            await action.allow(scope);
            expect(answers).to.deep.equal([scope]);
            // The server answers with the conversation from before the PR sync: still awaiting consent.
            expect(resolveTaskPullRequestConsentAction(input)).to.equal(undefined);
            // Once the conversation stops waiting, a later question is offered again.
            resolveTaskPullRequestConsentAction({ ...input, summary: { id: scope, taskPullRequest: { ...awaiting, state: 'open' } } });
            expect(resolveTaskPullRequestConsentAction(input)).to.not.equal(undefined);
        }
    });

    it('stays on offer when the request fails', async () => {
        const input = { summary: { id: 't1', taskPullRequest: awaiting }, allow: () => Promise.reject(new Error('offline')) };
        await resolveTaskPullRequestConsentAction(input)!.allow('task').then(() => expect.fail('should reject'), () => undefined);
        expect(resolveTaskPullRequestConsentAction(input)).to.not.equal(undefined);
    });
});
