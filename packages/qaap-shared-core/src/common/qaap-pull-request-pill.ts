// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentConversationSummaryDTO } from './qaap-agent-conversation-client';

/** What the pull request of a chat is doing, in the one word the user needs. */
export type QaapPullRequestStage = 'open' | 'checking' | 'failed' | 'fixing' | 'review' | 'ready' | 'conflict' | 'needs-you' | 'sign-in' | 'merged' | 'closed';

export interface QaapPullRequestStatus {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly url: string;
    readonly stage: QaapPullRequestStage;
    /** While `fixing`: which automatic attempt this is, and how many there are. */
    readonly attempt?: { readonly current: number; readonly max: number };
    /** Qaap follows it: it can be told to stop. */
    readonly watching: boolean;
    /** Automatic fixes stopped and can start over. */
    readonly canRetry: boolean;
    /** Qaap may merge it by itself: whether the user turned that on. Absent where it cannot. */
    readonly mergeWhenReady?: boolean;
}

type Source = Pick<QaapAgentConversationSummaryDTO, 'pullRequestWatch' | 'taskPullRequest' | 'linkedPullRequest'>;

/** The pull request of a chat and how it goes: the one Qaap follows, else the one of its task, else the linked one. */
export function resolveQaapPullRequestStatus(source: Source | undefined): QaapPullRequestStatus | undefined {
    const { pullRequestWatch: watch, taskPullRequest: task, linkedPullRequest: linked } = source ?? {};
    const watching = watch?.state === 'watching';
    const pr = watching ? watch : task?.number ? task : linked?.number ? linked : watch;
    if (!pr?.number) {
        return undefined;
    }
    const { owner, repo, number } = pr;
    const same = <T extends { readonly owner: string; readonly repo: string; readonly number?: number }>(other: T | undefined): T | undefined =>
        other?.number === number && other.owner.toLowerCase() === owner.toLowerCase() && other.repo.toLowerCase() === repo.toLowerCase() ? other : undefined;
    const ownWatch = same(watch);
    const ownTask = same(task);
    const ownLink = same(linked);
    const autofix = ownWatch?.autofix;
    const checks = ownWatch?.checks
        ?? (ownLink?.tests === 'passing' ? 'passed' : ownLink?.tests === 'failing' ? 'failed' : ownLink?.tests === 'pending' ? 'pending' : undefined);
    const stage = ((): QaapPullRequestStage => {
        for (const end of ['merged', 'closed'] as const) {
            if (ownWatch?.stopReason === end || ownTask?.state === end || ownLink?.state === end) {
                return end;
            }
        }
        if (watching && ownWatch?.pausedForToken) {
            return 'sign-in';
        }
        if (watching && autofix?.state === 'needs-you') {
            return 'needs-you';
        }
        const conflict = ownWatch?.conflict || autofix?.conflict || !ownWatch && ownLink?.mergeable === false;
        if (watching && autofix && autofix.attempts > 0 && (conflict || checks !== 'passed')) {
            return 'fixing';
        }
        if (conflict) {
            return 'conflict';
        }
        switch (checks) {
            case 'failed': return 'failed';
            case 'pending': return 'checking';
            case 'passed': return ownWatch?.draft || ownLink?.draft || ownTask?.state === 'draft-needs-attention' ? 'open' : ownWatch?.blocked ? 'review' : 'ready';
            default: return 'open';
        }
    })();
    return {
        owner, repo, number, stage,
        url: ownWatch?.url ?? ownTask?.url ?? `https://github.com/${owner}/${repo}/pull/${number}`,
        ...(stage === 'fixing' && autofix ? { attempt: { current: autofix.attempts, max: autofix.maxAttempts } } : {}),
        watching: watching && !!ownWatch,
        canRetry: watching && autofix?.state === 'needs-you',
        ...(watching && ownWatch?.mode === 'autofix' ? { mergeWhenReady: !!ownWatch.mergeWhenReady } : {}),
    };
}

/** "Checking", "Fixing 1/3"…; nothing for one that is simply open. */
export function qaapPullRequestStageLabel(status: Pick<QaapPullRequestStatus, 'stage' | 'attempt'>): string | undefined {
    switch (status.stage) {
        case 'checking': return nls.localize('qaap/pullRequestPill/checking', 'Checking');
        case 'failed': return nls.localize('qaap/pullRequestPill/failed', 'Checks failed');
        case 'fixing': return nls.localize('qaap/pullRequestPill/fixing', 'Fixing {0}/{1}', String(status.attempt?.current ?? 1), String(status.attempt?.max ?? 1));
        case 'review': return nls.localize('qaap/pullRequestPill/review', 'Needs a review');
        case 'ready': return nls.localize('qaap/pullRequestPill/ready', 'Ready to merge');
        case 'conflict': return nls.localize('qaap/pullRequestPill/conflict', 'Conflict');
        case 'needs-you': return nls.localize('qaap/pullRequestPill/needsYou', 'Needs you');
        case 'sign-in': return nls.localize('qaap/pullRequestPill/signIn', 'Sign in to GitHub');
        case 'merged': return nls.localize('qaap/pullRequestPill/merged', 'Merged');
        case 'closed': return nls.localize('qaap/pullRequestPill/closed', 'Closed');
        default: return undefined;
    }
}
