// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The pull request the backend opened for a conversation's task (`refs/heads/qaap/task/<id>`), kept
 * on the conversation so later turns push to the same branch and rewrite the same evidence section.
 */
export interface QaapTaskPullRequest {
    readonly owner: string;
    readonly repo: string;
    /** Set once the pull request exists; absent while only a failure has been recorded. */
    readonly number?: number;
    readonly url?: string;
    /** The title Qaap wrote last: another one on GitHub is the user's, and stays. */
    readonly publishedTitle?: string;
    /** GraphQL node id, used to flip the draft state. */
    readonly nodeId?: string;
    /**
     * GitHub login that opened the pull request (the token's user); the autofix author check uses it for a
     * skip-auth desktop owner.
     */
    readonly authorLogin?: string;
    /** Head branch name (`qaap/task/<conversationId>`). */
    readonly branch: string;
    readonly baseBranch?: string;
    /** Commit the branch was cut from (diffstat base). */
    readonly baseSha?: string;
    /** Last commit pushed to {@link branch}. */
    readonly headSha?: string;
    /** The last merge of the base branch Qaap pushed: its commit, the base's, and what of the task it already had. */
    readonly baseMerge?: {
        readonly headSha: string;
        readonly baseSha: string;
        readonly at: number;
        readonly lastUserMessageId?: string;
        /** {@link ownCommits} when it was made: a branch rebuilt from this merge has them. */
        readonly ownCommits?: QaapTaskPullRequestOwnCommits;
        /** Conflicts settled since the last push of own commits, by this merge and earlier ones, oldest first. */
        readonly settled?: readonly QaapTaskPullRequestSettledFiles[];
    };
    /** The checkout's HEAD whose commits the user pushed to the pull request last, and the last turn it had then. */
    readonly ownCommits?: QaapTaskPullRequestOwnCommits;
    /**
     * - `open`: the PR is green and up to date.
     * - `draft-needs-attention`: red verification/review, blocked turn or conflict; lands in "Needs you".
     * - `awaiting-consent`: the work is ready but the owner has not yet allowed Qaap to open pull requests
     *   on this repository (one-time consent per user and repository); nothing was pushed.
     * - `needs-sign-in`: no usable GitHub token for the owner (sign in again); nothing was pushed.
     * - `merged` / `closed`: the pull request was observed merged or closed on GitHub; it is finished. A later
     *   change of the same task starts a new branch and pull request instead of touching this one.
     */
    readonly state: QaapTaskPullRequestState;
    /** Last user message whose turn is already part of {@link headSha}. */
    readonly lastUserMessageId?: string;
    /** Last commit pushed to `refs/qaap/evidence/<conversationId>`. */
    readonly evidenceSha?: string;
    /** Evidence ids (screenshots) contained in {@link evidenceSha}. */
    readonly evidenceIds?: readonly string[];
    /** Repository visibility as GitHub reported it when the PR was opened. */
    readonly repoPrivate?: boolean;
    /** Why the last attempt did not produce an up-to-date pull request. */
    readonly lastError?: string;
    /** Newest checkpoint-restore (`restoredFrom` snapshot) already reflected in the branch. */
    readonly restoreSeenAt?: number;
    /** Set when the branch was rebuilt from its base after a rewind or a checkpoint restore. */
    readonly rebuiltAt?: number;
    /** What happened the last time the remote branch had moved under us. */
    readonly divergence?: QaapTaskPullRequestDivergence;
    readonly updatedAt: number;
}

/** Files whose settled text a merge of the base also wrote to the checkout: the merge, and the last turn the pull request had. */
export interface QaapTaskPullRequestSettledFiles {
    readonly headSha: string;
    readonly lastUserMessageId?: string;
    readonly files: readonly string[];
}

/** A push of the user's own commits: the checkout's HEAD then, and the last turn the pull request had. */
export interface QaapTaskPullRequestOwnCommits {
    readonly sha: string;
    readonly lastUserMessageId?: string;
}

export type QaapTaskPullRequestState = 'open' | 'draft-needs-attention' | 'awaiting-consent' | 'needs-sign-in' | 'merged' | 'closed';

/** True when the pull request was merged or closed on GitHub: the task's branch is finished. */
export function isTaskPullRequestFinished(pr: QaapTaskPullRequest | undefined): boolean {
    return pr?.state === 'merged' || pr?.state === 'closed';
}

/** Someone else pushed to the task branch: either we built on their commit, or we moved to a new branch. */
export interface QaapTaskPullRequestDivergence {
    readonly at: number;
    /** The foreign remote head we found. */
    readonly remoteSha: string;
    readonly resolution: 'built-on-remote' | 'new-branch';
    /** For `new-branch`: the branch and PR we left behind. */
    readonly previousBranch?: string;
    readonly previousNumber?: number;
    /**
     * For `new-branch` after the previous pull request was finished rather than pushed over: whether it was merged or
     * closed. Absent for a divergence (someone else pushed to the branch).
     */
    readonly previousState?: 'merged' | 'closed';
}

/** GET `/agent-conversations/:id/task-pull-request/commits`: whether the user committed work the pull request lacks. */
export interface QaapTaskPullRequestCommitsResponse {
    readonly pending: boolean;
}

/** POST body of `/agent-conversations/:id/task-pull-request/consent`. */
export type QaapTaskPullRequestConsentRequest =
    | { readonly allow: boolean; readonly allowTask?: never; readonly taskRepository?: never }
    // A separate field makes older servers reject task-only grants instead of allowing the entire repo.
    | { readonly allowTask: boolean; readonly taskRepository: string; readonly allow?: never };

/**
 * True when the task pull request needs the human: red, awaiting consent, sign-in, or a failed update.
 * A merged or closed pull request is finished, not something to act on.
 */
export function taskPullRequestNeedsAttention(pr: QaapTaskPullRequest | undefined): boolean {
    if (!pr || isTaskPullRequestFinished(pr)) {
        return false;
    }
    return pr.state !== 'open' || !!pr.lastError;
}

/** True when the work is ready and only the owner's one-time consent for the repository is missing. */
export function taskPullRequestAwaitsConsent(pr: QaapTaskPullRequest | undefined): boolean {
    return pr?.state === 'awaiting-consent';
}
