// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from './qaap-agent-conversation-client';
import { qaapPullRequestStageLabel, resolveQaapPullRequestStatus } from './qaap-pull-request-pill';
import type { QaapPullRequestAutofixSummary, QaapPullRequestWatchSummary } from './qaap-pull-request-watch';

describe('resolveQaapPullRequestStatus', () => {

    const pr = { owner: 'acme', repo: 'web', number: 12 };
    const autofix: QaapPullRequestAutofixSummary = { state: 'active', attempts: 0, maxAttempts: 3 };
    const watch = (extra: Partial<QaapPullRequestWatchSummary> = {}): Partial<QaapAgentConversationSummaryDTO> =>
        ({ pullRequestWatch: { ...pr, state: 'watching', startedBy: 'task-pr', mode: 'autofix', autofix, ...extra } });
    const shown = (source: Partial<QaapAgentConversationSummaryDTO>): string | undefined => {
        const status = resolveQaapPullRequestStatus(source);
        return status && `#${status.number} ${qaapPullRequestStageLabel(status) ?? '-'}`;
    };

    it('says in one word how the pull request goes, from open to merged', () => {
        expect(shown({})).to.equal(undefined);
        expect(shown(watch())).to.equal('#12 -');
        expect(shown(watch({ checks: 'pending' }))).to.equal('#12 Checking');
        expect(shown(watch({ checks: 'failed' }))).to.equal('#12 Checks failed');
        expect(shown(watch({ checks: 'pending', autofix: { ...autofix, attempts: 2 } }))).to.equal('#12 Fixing 2/3');
        expect(shown(watch({ checks: 'passed', autofix: { ...autofix, attempts: 2 } }))).to.equal('#12 Ready to merge');
        expect(shown(watch({ checks: 'passed', conflict: true }))).to.equal('#12 Conflict');
        expect(shown(watch({ conflict: true, autofix: { ...autofix, attempts: 1 } }))).to.equal('#12 Fixing 1/3');
        expect(shown(watch({ checks: 'passed', draft: true }))).to.equal('#12 -');
        expect(shown(watch({ checks: 'passed', blocked: true }))).to.equal('#12 Needs a review');
        expect(shown(watch({ checks: 'pending', blocked: true }))).to.equal('#12 Checking');
        expect(shown(watch({ checks: 'failed', autofix: { ...autofix, state: 'needs-you', stopReason: 'max-attempts' } }))).to.equal('#12 Needs you');
        expect(shown(watch({ checks: 'passed', pausedForToken: true }))).to.equal('#12 Sign in to GitHub');
        expect(shown(watch({ state: 'stopped', stopReason: 'merged', checks: 'passed' }))).to.equal('#12 Merged');
    });

    it('can be stopped while Qaap follows it, and tried again when the fixes gave up', () => {
        expect(resolveQaapPullRequestStatus(watch())).to.include({ watching: true, canRetry: false, url: 'https://github.com/acme/web/pull/12' });
        expect(resolveQaapPullRequestStatus(watch({ autofix: { ...autofix, state: 'needs-you' } }))).to.include({ watching: true, canRetry: true });
        expect(resolveQaapPullRequestStatus(watch({ state: 'stopped', stopReason: 'user' }))).to.include({ watching: false, canRetry: false });
    });

    it('takes the one Qaap follows, else the one of the task, else the linked one, and never mixes two', () => {
        const task = { ...pr, number: 7, branch: 'b', state: 'open' as const, updatedAt: 1 };
        const linked = { ...pr, number: 5, state: 'open' as const, tests: 'failing' as const };
        expect(shown({ linkedPullRequest: linked })).to.equal('#5 Checks failed');
        expect(shown({ linkedPullRequest: linked, taskPullRequest: task })).to.equal('#7 -');
        expect(shown({ linkedPullRequest: linked, taskPullRequest: task, ...watch({ checks: 'pending' }) })).to.equal('#12 Checking');
        expect(shown({ taskPullRequest: { ...task, state: 'draft-needs-attention' }, ...watch({ number: 7, checks: 'passed' }) })).to.equal('#7 -');
        expect(shown({ taskPullRequest: { ...task, number: undefined, state: 'awaiting-consent' } })).to.equal(undefined);
    });
});
