// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/*
 * "Watch pull request": a conversation follows a GitHub pull request and its agent is woken when the
 * checks finish or a review or comment arrives (backend: `QaapPullRequestWatchService`). In `autofix`
 * mode (the task pull request Qaap opened, doc/qaap-pr-autofix.md) a failed CI run, a review or a
 * comment from someone with write access wakes the agent to fix it, up to a cap of attempts. This module
 * is the DOM-free and IO-free part: the persisted state, the agent's control marker and the diff of two
 * polls into typed events.
 */

/** Aggregate of the head commit's checks. */
export type QaapPullRequestWatchChecksState = 'pending' | 'passed' | 'failed' | 'none';

/** What the last poll saw; the next poll diffs against it. */
export interface QaapPullRequestWatchLastSeen {
    readonly headSha?: string;
    readonly checks?: QaapPullRequestWatchChecksState;
    /** Newest review ids already reported (capped at {@link QAAP_PR_WATCH_MAX_REVIEW_IDS}). */
    readonly reviewIds: readonly number[];
    /**
     * Newest issue comment ids already reported (capped at {@link QAAP_PR_WATCH_MAX_COMMENT_IDS}). Watches
     * saved before review comments got their own list keep both kinds here.
     */
    readonly commentIds: readonly number[];
    /** Newest inline review comment ids already reported (a separate id sequence from issue comments). */
    readonly reviewCommentIds?: readonly number[];
    readonly prState?: 'open' | 'closed' | 'merged';
    /** Base commit of the last poll (a conflict is reported once per head and base pair). */
    readonly baseSha?: string;
    /** `false` when the last poll saw a merge conflict; absent while GitHub was computing it. */
    readonly mergeable?: boolean;
    readonly draft?: boolean;
    /** GitHub does not let it be merged although it has no conflict: a review or another rule is missing. */
    readonly blocked?: boolean;
    /**
     * Head commit whose failed checks were already reported (a failed fetch reading as "no checks" never re-reports
     * them). Empty: nothing reported (Retry); absent: a watch saved before this field.
     */
    readonly checksFailedReportedFor?: string;
    /** `head:base` pair whose conflict was already reported. */
    readonly conflictReportedFor?: string;
}

/** `watch`: wake on every change (started by the user or the agent). `autofix`: the task PR's fix loop. */
export type QaapPullRequestWatchMode = 'watch' | 'autofix' | 'notify';

/** Why the autofix loop handed the pull request back to the user. */
export type QaapPullRequestAutofixStopReason =
    /** {@link QaapPullRequestAutofixState.maxAttempts} automatic attempts in a row did not make CI green. */
    | 'max-attempts'
    /** {@link QAAP_PR_AUTOFIX_LIFETIME_ATTEMPTS} wakes (CI or review) on this pull request in total. */
    | 'lifetime-limit'
    /** The agent's fix turn pushed nothing new (it judged the failure not fixable, or the push failed). */
    | 'no-change'
    /** The conversation asks for approval on every tool: an unattended turn would wait forever. */
    | 'approval-required';

/** State of the autofix loop on a task pull request (only on `mode: 'autofix'`). */
export interface QaapPullRequestAutofixState {
    readonly state: 'active' | 'needs-you';
    readonly stopReason?: QaapPullRequestAutofixStopReason;
    /** Automatic attempts (CI) in a row; a stable green run, the user writing or Retry resets it. */
    readonly attempts: number;
    /**
     * Consecutive wakes made only of trusted review bot events; reset only by a person (review/comment from a person,
     * a message sent by a person, Retry), never by green CI.
     */
    readonly botAttempts?: number;
    /** Every wake on this pull request since the loop was armed, CI or review (never reset by green runs). */
    readonly lifetimeAttempts: number;
    readonly maxAttempts: number;
    readonly lastAttemptAt?: number;
    /** The wake message of the last attempt (its turn is what the next poll judges). */
    readonly lastAttemptMessageId?: string;
    /** `ci`: a failed CI run; `review`: a review or comment from someone with write access; `conflict`: with the base branch. */
    readonly lastAttemptKind?: 'ci' | 'review' | 'conflict';
    /** Pull request head when the last attempt was made. */
    readonly lastAttemptHeadSha?: string;
    readonly stoppedAt?: number;
    /** The user was told (push, PR comment) about the stop recorded at {@link stoppedAt}. */
    readonly notifiedStopAt?: number;
    /** Head commit the loop last saw and when it first saw it (the busy probe stops counting 2 h after a push). */
    readonly headSha?: string;
    readonly headSeenAt?: number;
    /** Consecutive polls that saw all checks green on {@link headSha} (two reset the attempts). */
    readonly passedStreak?: number;
    /** Head commit the user was told is ready to merge (once per commit). */
    readonly readyNotifiedFor?: string;
    /** Reviews and comments not passed to the agent because their author has no write access. */
    readonly ignoredUntrusted?: number;
    /** Set while GitHub reports a merge conflict with the base branch. */
    readonly conflict?: { readonly headSha?: string; readonly baseSha?: string; readonly at: number };
    /** The merge of the base branch whose conflicts the agent settles now: its base, and the pull request's head it was made on. */
    readonly baseMerge?: { readonly branch: string; readonly baseSha: string; readonly headSha: string; readonly failures?: number };
    /** `head:base` of the last conflict Qaap acted on, so that each is taken once. */
    readonly conflictTakenFor?: string;
    /** Why the user was last told that the conflict needs them, so that each move of the base does not say it again. */
    readonly conflictHandedBack?: string;
    /** Latest poll time of a trusted review or comment that has not woken the agent yet (settle window). */
    readonly humanEventAt?: number;
    /** When the last attempt's turn was seen finished (the owner's `@qaap` written during a turn is ignored). */
    readonly lastAttemptEndedAt?: number;
}

/** A pull request a conversation watches; persisted on the conversation so it survives restarts. */
export interface QaapPullRequestWatch {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly url?: string;
    readonly startedAt: number;
    /** `task-pr`: armed by Qaap on the pull request it opened for the task (autofix). */
    readonly startedBy: 'agent' | 'user' | 'task-pr';
    readonly state: 'watching' | 'stopped';
    /** `autofix-off`: the user turned the conversation's autofix switch off (turning it on re-arms it). */
    readonly stopReason?: 'merged' | 'closed' | 'user' | 'error' | 'autofix-off';
    /** Omitted means `watch`. */
    readonly mode?: QaapPullRequestWatchMode;
    readonly autofix?: QaapPullRequestAutofixState;
    /** The user asked Qaap to merge this pull request by itself once everything passes (task pull requests only, off by default). */
    readonly mergeWhenReady?: boolean;
    readonly lastSeen: QaapPullRequestWatchLastSeen;
    /**
     * Events detected while the agent was busy (or out of wake budget), delivered on the next quiet sweep.
     * Strings are events saved before they were typed.
     */
    readonly pendingEvents?: readonly QaapPullRequestWatchPendingEvent[];
    /** Unset until the first poll, which only records the baseline. */
    readonly lastPolledAt?: number;
    readonly lastError?: string;
    /** Consecutive failed polls (auth / not found); the watch stops at three. */
    readonly consecutiveFailures?: number;
    /** Set while the owner's GitHub token is missing or rejected: polling waits for it without counting failures. */
    readonly pausedForToken?: boolean;
    /** Wake times of the last hour (rate limit). */
    readonly recentWakes?: readonly number[];
    /** The agent message whose marker started this watch (a restart never replays it). */
    readonly sourceMessageId?: string;
}

/** The part of a watch the conversation summary carries to the UI. */
export interface QaapPullRequestWatchSummary {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly url?: string;
    readonly state: 'watching' | 'stopped';
    readonly startedBy: QaapPullRequestWatch['startedBy'];
    readonly stopReason?: QaapPullRequestWatch['stopReason'];
    readonly mode?: QaapPullRequestWatchMode;
    readonly checks?: QaapPullRequestWatchChecksState;
    /** The last poll saw a merge conflict with the base branch. */
    readonly conflict?: boolean;
    readonly draft?: boolean;
    readonly blocked?: boolean;
    readonly autofix?: QaapPullRequestAutofixSummary;
    readonly mergeWhenReady?: boolean;
    /** The owner's GitHub token is missing: the watch waits for the next sign-in. */
    readonly pausedForToken?: boolean;
}

/** What the transcript row shows of the autofix loop. */
export interface QaapPullRequestAutofixSummary {
    readonly state: QaapPullRequestAutofixState['state'];
    readonly stopReason?: QaapPullRequestAutofixStopReason;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly conflict?: boolean;
    readonly ignoredUntrusted?: number;
}

export function summarizePullRequestWatch(watch: QaapPullRequestWatch | undefined): QaapPullRequestWatchSummary | undefined {
    if (!watch) {
        return undefined;
    }
    return {
        owner: watch.owner,
        repo: watch.repo,
        number: watch.number,
        ...(watch.url ? { url: watch.url } : {}),
        state: watch.state,
        startedBy: watch.startedBy,
        ...(watch.stopReason ? { stopReason: watch.stopReason } : {}),
        ...(watch.mode === 'autofix' ? { mode: 'autofix' as const } : {}),
        ...(watch.mode === 'notify' ? { mode: 'notify' as const } : {}),
        ...(watch.lastSeen.checks ? { checks: watch.lastSeen.checks } : {}),
        ...(watch.lastSeen.mergeable === false ? { conflict: true } : {}),
        ...(watch.lastSeen.draft ? { draft: true } : {}),
        ...(watch.lastSeen.blocked ? { blocked: true } : {}),
        ...(watch.mode === 'autofix' && watch.autofix ? {
            autofix: {
                state: watch.autofix.state,
                ...(watch.autofix.stopReason ? { stopReason: watch.autofix.stopReason } : {}),
                attempts: watch.autofix.attempts,
                maxAttempts: watch.autofix.maxAttempts,
                ...(watch.autofix.conflict ? { conflict: true } : {}),
                ...(watch.autofix.ignoredUntrusted ? { ignoredUntrusted: watch.autofix.ignoredUntrusted } : {}),
            },
        } : {}),
        ...(watch.mode === 'autofix' && watch.mergeWhenReady ? { mergeWhenReady: true } : {}),
        ...(watch.pausedForToken ? { pausedForToken: true } : {}),
    };
}

/** Default cap of automatic autofix attempts in a row (`QAAP_PR_AUTOFIX_MAX_ATTEMPTS`). */
export const QAAP_PR_AUTOFIX_DEFAULT_MAX_ATTEMPTS = 3;
/** Autofix wakes (CI or review) allowed on one pull request in total, until Retry (ping-pong and comment-loop guard). */
export const QAAP_PR_AUTOFIX_LIFETIME_ATTEMPTS = 10;

/** A fresh autofix loop. */
export function createPullRequestAutofixState(maxAttempts: number = QAAP_PR_AUTOFIX_DEFAULT_MAX_ATTEMPTS): QaapPullRequestAutofixState {
    return { state: 'active', attempts: 0, botAttempts: 0, lifetimeAttempts: 0, maxAttempts: Math.max(1, Math.floor(maxAttempts)) };
}

/** The GitHub page of a watched pull request. */
export function pullRequestWatchUrl(watch: Pick<QaapPullRequestWatch, 'owner' | 'repo' | 'number' | 'url'>): string {
    return watch.url?.trim() || `https://github.com/${watch.owner}/${watch.repo}/pull/${watch.number}`;
}

export const QAAP_PR_WATCH_MAX_REVIEW_IDS = 50;
export const QAAP_PR_WATCH_MAX_COMMENT_IDS = 100;
/** Pending events kept while the agent is busy; the oldest are dropped first. */
export const QAAP_PR_WATCH_MAX_PENDING_EVENTS = 20;

/**
 * Control marker an agent puts on its own line in its final message to have Qaap watch a pull request:
 * `@@QAAP:WATCH_PR@@ 42` (the conversation's repository) or `@@QAAP:WATCH_PR@@ https://github.com/o/r/pull/42`.
 */
export const QAAP_AGENT_WATCH_PR_MARKER = '@@QAAP:WATCH_PR@@';

/** Request body for `POST /qaap/api/agent-conversations/:id/pull-request-watch`. */
export interface QaapStartPullRequestWatchBody {
    readonly number?: number;
    readonly owner?: string;
    readonly repo?: string;
    readonly url?: string;
}

/** What the marker asks for. Without `owner`/`repo` the number refers to the conversation's repository. */
export interface QaapPullRequestWatchRequest {
    readonly number: number;
    readonly owner?: string;
    readonly repo?: string;
}

const PR_URL = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/(\d{1,9})(?:[/?#].*)?$/i;
const PR_NUMBER = /^#?(\d{1,9})$/;

/** Parses the argument of the marker: a number (`42`, `#42`) or a GitHub pull request URL. */
export function parsePullRequestWatchTarget(value: string | undefined): QaapPullRequestWatchRequest | undefined {
    const text = value?.trim().replace(/^[<`]+|[>`.,;]+$/g, '') ?? '';
    if (!text) {
        return undefined;
    }
    const url = PR_URL.exec(text);
    if (url) {
        const number = Number.parseInt(url[3], 10);
        return number > 0 ? { owner: url[1], repo: url[2].replace(/\.git$/i, ''), number } : undefined;
    }
    const plain = PR_NUMBER.exec(text);
    if (plain) {
        const number = Number.parseInt(plain[1], 10);
        return number > 0 ? { number } : undefined;
    }
    return undefined;
}

/**
 * Finds the watch marker in an agent's final text: a line that starts with the marker, outside fenced
 * code blocks (an agent explaining the marker in a code sample does not trigger it). The last valid
 * marker line wins.
 */
export function parseAgentWatchPullRequestSignal(finalVisibleText: string | undefined): QaapPullRequestWatchRequest | undefined {
    if (!finalVisibleText || !finalVisibleText.includes(QAAP_AGENT_WATCH_PR_MARKER)) {
        return undefined;
    }
    let inFence = false;
    let found: QaapPullRequestWatchRequest | undefined;
    for (const raw of finalVisibleText.split('\n')) {
        const line = raw.trim();
        if (line.startsWith('```') || line.startsWith('~~~')) {
            inFence = !inFence;
            continue;
        }
        if (inFence || !line.startsWith(QAAP_AGENT_WATCH_PR_MARKER)) {
            continue;
        }
        const parsed = parsePullRequestWatchTarget(line.slice(QAAP_AGENT_WATCH_PR_MARKER.length));
        if (parsed) {
            found = parsed;
        }
    }
    return found;
}

/** One check of the head commit as the poll saw it. */
export interface QaapPullRequestWatchCheck {
    readonly name: string;
    readonly status: 'queued' | 'in_progress' | 'completed';
    readonly conclusion?: string;
    readonly url?: string;
    /** Check run id (GitHub Actions: also the job id). Absent for legacy commit statuses. */
    readonly id?: number;
    readonly appSlug?: string;
    readonly outputTitle?: string;
    readonly outputSummary?: string;
    readonly annotationsCount?: number;
}

/** Who wrote a review or comment, as GitHub reports it. */
export interface QaapPullRequestWatchAuthored {
    readonly author: string;
    /** GitHub `user.type` (`User`, `Bot`, …). */
    readonly authorType?: string;
    /** GitHub `author_association`, upper case. */
    readonly authorAssociation?: string;
    /** When GitHub says it was written (`created_at` / `submitted_at`, epoch ms). */
    readonly createdAt?: number;
    /** Set by the trust filter: the owner's own `@qaap …` (never resumes a stopped autofix loop). */
    readonly viaOwnerMention?: boolean;
    /** Set by the trust filter: a configured trusted review bot (for example Codex review). Never resets or resumes an autofix loop. */
    readonly viaTrustedBot?: boolean;
}

export interface QaapPullRequestWatchReview extends QaapPullRequestWatchAuthored {
    readonly id: number;
    /** GitHub review state (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, …), any case. */
    readonly state: string;
    readonly body?: string;
}

export interface QaapPullRequestWatchComment extends QaapPullRequestWatchAuthored {
    readonly id: number;
    /** `issue`: conversation tab; `review`: inline on the diff. Omitted (old callers) means `review` when `path` is set. */
    readonly kind?: 'issue' | 'review';
    readonly body?: string;
    /** Review (inline) comments: the file and line they are on. */
    readonly path?: string;
    readonly line?: number;
}

/** One poll of the pull request. */
export interface QaapPullRequestWatchSnapshot {
    readonly prState: 'open' | 'closed' | 'merged';
    readonly headSha?: string;
    readonly baseSha?: string;
    /** `false` on a merge conflict, absent while GitHub computes it. */
    readonly mergeable?: boolean;
    readonly checks: readonly QaapPullRequestWatchCheck[];
    readonly reviews: readonly QaapPullRequestWatchReview[];
    readonly comments: readonly QaapPullRequestWatchComment[];
}

/** A failed check as an event carries it. */
export interface QaapPullRequestWatchFailedCheck {
    readonly name: string;
    readonly conclusion?: string;
    readonly url?: string;
    readonly id?: number;
    readonly appSlug?: string;
    readonly outputTitle?: string;
    readonly outputSummary?: string;
    readonly annotationsCount?: number;
    /**
     * The agent can act on it: `failure`, `timed_out`, `startup_failure`. A cancelled run, one waiting for
     * approval (`action_required`) or a stale one is reported but never spends an autofix attempt.
     */
    readonly actionable: boolean;
}

/** What changed between two polls. Review and comment events keep their author for the trust filter. */
export type QaapPullRequestWatchEvent =
    | { readonly kind: 'checks-failed'; readonly headSha?: string; readonly checks: readonly QaapPullRequestWatchFailedCheck[] }
    | { readonly kind: 'checks-passed'; readonly headSha?: string }
    | ({ readonly kind: 'review'; readonly id: number; readonly state: string; readonly body: string } & QaapPullRequestWatchAuthored)
    | ({
        readonly kind: 'comment'; readonly id: number; readonly commentKind: 'issue' | 'review'; readonly body: string;
        readonly path?: string; readonly line?: number;
    } & QaapPullRequestWatchAuthored)
    | { readonly kind: 'conflict'; readonly headSha?: string; readonly baseSha?: string };

/** A queued event: typed, or a plain line saved by an older version. */
export type QaapPullRequestWatchPendingEvent = QaapPullRequestWatchEvent | string;

export interface QaapPullRequestWatchDiff {
    readonly lastSeen: QaapPullRequestWatchLastSeen;
    /** One per meaningful change, oldest first. */
    readonly events: readonly QaapPullRequestWatchEvent[];
    /** Set when the pull request was merged or closed: the watch ends. */
    readonly terminal?: 'merged' | 'closed';
}

const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
/** Failures the agent can fix by changing code (the others are reported only). */
const ACTIONABLE_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'timed_out', 'startup_failure']);
/** Longest review or comment body kept on an event (the wake message cuts it further). */
export const QAAP_PR_WATCH_EVENT_BODY_LIMIT = 4_000;

/** `none` without checks, `pending` while any runs, `failed` when any finished red, else `passed`. */
export function summarizePullRequestWatchChecks(checks: readonly QaapPullRequestWatchCheck[]): QaapPullRequestWatchChecksState {
    if (checks.length === 0) {
        return 'none';
    }
    if (checks.some(check => check.status !== 'completed')) {
        return 'pending';
    }
    return checks.some(check => isFailedCheck(check)) ? 'failed' : 'passed';
}

function isFailedCheck(check: QaapPullRequestWatchCheck): boolean {
    return check.status === 'completed' && FAILED_CONCLUSIONS.has((check.conclusion ?? '').toLowerCase());
}

function boundBody(text: string | undefined): string {
    const trimmed = (text ?? '').trim();
    return trimmed.length > QAAP_PR_WATCH_EVENT_BODY_LIMIT ? `${trimmed.slice(0, QAAP_PR_WATCH_EVENT_BODY_LIMIT)}…` : trimmed;
}

/**
 * New ids are those not seen yet; once the capped list is full, only ids above its smallest one count
 * (GitHub ids grow over time), so an old item that fell off the cap is never reported twice.
 */
function isNewId(id: number, seen: readonly number[], cap: number): boolean {
    if (seen.includes(id)) {
        return false;
    }
    return seen.length < cap || id > Math.min(...seen);
}

function rememberIds(seen: readonly number[], ids: readonly number[], cap: number): number[] {
    const merged = [...new Set([...seen, ...ids])].sort((a, b) => a - b);
    return merged.slice(Math.max(0, merged.length - cap));
}

function commentKindOf(comment: QaapPullRequestWatchComment): 'issue' | 'review' {
    return comment.kind ?? (comment.path ? 'review' : 'issue');
}

function authoredFields(item: QaapPullRequestWatchAuthored): QaapPullRequestWatchAuthored {
    return {
        author: item.author,
        ...(item.authorType ? { authorType: item.authorType } : {}),
        ...(item.authorAssociation ? { authorAssociation: item.authorAssociation } : {}),
        ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
    };
}

/**
 * Diffs a poll against what the watch saw last. The first poll (`watch.lastPolledAt` unset) records the
 * baseline: reviews and comments that already exist are not reported, but checks that already finished red
 * are, so watching a pull request whose CI just failed wakes the agent at once. Failed checks are reported
 * once per head commit; a conflict once per head and base pair.
 */
export function diffPullRequestWatch(
    watch: Pick<QaapPullRequestWatch, 'lastSeen' | 'lastPolledAt'>,
    snapshot: QaapPullRequestWatchSnapshot,
): QaapPullRequestWatchDiff {
    const baseline = watch.lastPolledAt === undefined;
    const previous = watch.lastSeen;
    const checks = summarizePullRequestWatchChecks(snapshot.checks);
    // Watches saved before review comments had their own list kept both kinds in `commentIds` (a full mixed list
    // could hide new issue comments behind higher inline ids): their first poll re-records the comment baseline.
    const legacyComments = previous.reviewCommentIds === undefined;
    const previousReviewCommentIds = previous.reviewCommentIds ?? previous.commentIds;
    const issueComments = snapshot.comments.filter(comment => commentKindOf(comment) === 'issue');
    const reviewComments = snapshot.comments.filter(comment => commentKindOf(comment) === 'review');
    const headKey = snapshot.headSha ?? '';
    const conflictKey = `${headKey}:${snapshot.baseSha ?? ''}`;
    // Watches saved before `checksFailedReportedFor` existed: a head already seen red counts as reported.
    const reportedFor = previous.checksFailedReportedFor
        ?? (previous.checks === 'failed' && previous.headSha !== undefined ? previous.headSha : undefined);
    const failedNow = checks === 'failed' && reportedFor !== headKey;
    const conflictNow = snapshot.mergeable === false && previous.conflictReportedFor !== conflictKey;
    const lastSeen: QaapPullRequestWatchLastSeen = {
        ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}),
        checks,
        reviewIds: rememberIds(previous.reviewIds, snapshot.reviews.map(review => review.id), QAAP_PR_WATCH_MAX_REVIEW_IDS),
        commentIds: rememberIds(legacyComments ? [] : previous.commentIds, issueComments.map(comment => comment.id), QAAP_PR_WATCH_MAX_COMMENT_IDS),
        reviewCommentIds: rememberIds(previousReviewCommentIds, reviewComments.map(comment => comment.id), QAAP_PR_WATCH_MAX_COMMENT_IDS),
        prState: snapshot.prState,
        ...(snapshot.baseSha ? { baseSha: snapshot.baseSha } : {}),
        ...(snapshot.mergeable !== undefined ? { mergeable: snapshot.mergeable } : {}),
        // Kept through a poll that read no checks (a failed fetch reads as `none`); a re-run (`pending`) or a
        // green run clears it, so the re-run failing again is reported.
        ...(checks === 'failed' || (checks === 'none' && reportedFor === headKey) ? { checksFailedReportedFor: headKey } : {}),
        ...(snapshot.mergeable === false ? { conflictReportedFor: conflictKey }
            : snapshot.mergeable === undefined && previous.conflictReportedFor ? { conflictReportedFor: previous.conflictReportedFor } : {}),
    };
    if (snapshot.prState !== 'open') {
        return { lastSeen, events: [], terminal: snapshot.prState };
    }
    const events: QaapPullRequestWatchEvent[] = [];
    const checksChanged = previous.checks !== checks || previous.headSha !== snapshot.headSha;
    if (failedNow) {
        const failed = snapshot.checks.filter(isFailedCheck).map(check => ({
            name: check.name,
            ...(check.conclusion ? { conclusion: check.conclusion } : {}),
            ...(check.url ? { url: check.url } : {}),
            ...(check.id ? { id: check.id } : {}),
            ...(check.appSlug ? { appSlug: check.appSlug } : {}),
            ...(check.outputTitle ? { outputTitle: check.outputTitle } : {}),
            ...(check.outputSummary ? { outputSummary: check.outputSummary } : {}),
            ...(check.annotationsCount !== undefined ? { annotationsCount: check.annotationsCount } : {}),
            actionable: ACTIONABLE_CONCLUSIONS.has((check.conclusion ?? '').toLowerCase()),
        }));
        events.push({ kind: 'checks-failed', ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}), checks: failed });
    } else if (checks === 'passed' && !baseline && checksChanged) {
        events.push({ kind: 'checks-passed', ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}) });
    }
    if (conflictNow) {
        events.push({
            kind: 'conflict',
            ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}),
            ...(snapshot.baseSha ? { baseSha: snapshot.baseSha } : {}),
        });
    }
    if (!baseline) {
        for (const review of [...snapshot.reviews].sort((a, b) => a.id - b.id)) {
            const state = review.state.toLowerCase();
            const body = boundBody(review.body);
            // A comment-only review with no body is the wrapper of inline comments, reported one by one below.
            if (!isNewId(review.id, previous.reviewIds, QAAP_PR_WATCH_MAX_REVIEW_IDS) || state === 'pending' || state === 'dismissed'
                || (state === 'commented' && !body)) {
                continue;
            }
            events.push({ kind: 'review', id: review.id, state, body, ...authoredFields(review) });
        }
        const newComments = legacyComments ? [] : [
            ...issueComments.filter(comment => isNewId(comment.id, previous.commentIds, QAAP_PR_WATCH_MAX_COMMENT_IDS)),
            ...reviewComments.filter(comment => isNewId(comment.id, previousReviewCommentIds, QAAP_PR_WATCH_MAX_COMMENT_IDS)),
        ];
        for (const comment of newComments) {
            events.push({
                kind: 'comment',
                id: comment.id,
                commentKind: commentKindOf(comment),
                body: boundBody(comment.body),
                ...(comment.path ? { path: comment.path } : {}),
                ...(comment.line ? { line: comment.line } : {}),
                ...authoredFields(comment),
            });
        }
    }
    return { lastSeen, events };
}

/** Same event (a review, comment or check failure seen twice is queued once). */
function pendingEventKey(event: QaapPullRequestWatchPendingEvent): string {
    if (typeof event === 'string') {
        return `text:${event}`;
    }
    switch (event.kind) {
        case 'review': return `review:${event.id}`;
        case 'comment': return `comment:${event.commentKind}:${event.id}`;
        case 'checks-failed': return `checks-failed:${event.headSha ?? ''}`;
        case 'checks-passed': return `checks-passed:${event.headSha ?? ''}`;
        case 'conflict': return `conflict:${event.headSha ?? ''}:${event.baseSha ?? ''}`;
    }
}

/** Appends events to the pending queue, dropping duplicates and the oldest beyond the cap. */
export function mergePullRequestWatchPendingEvents(
    pending: readonly QaapPullRequestWatchPendingEvent[] | undefined,
    events: readonly QaapPullRequestWatchPendingEvent[],
): QaapPullRequestWatchPendingEvent[] {
    const merged = [...(pending ?? [])];
    const keys = new Set(merged.map(pendingEventKey));
    for (const event of events) {
        const key = pendingEventKey(event);
        if (!keys.has(key)) {
            keys.add(key);
            merged.push(event);
        }
    }
    return merged.slice(Math.max(0, merged.length - QAAP_PR_WATCH_MAX_PENDING_EVENTS));
}
