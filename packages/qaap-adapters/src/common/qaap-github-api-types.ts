// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapPlanLimitReason } from './qaap-plan-limit';

export const QAAP_AUTH_API_PATH = '/qaap/api/auth';
export const QAAP_GITHUB_API_PATH = '/qaap/api/github';
/** Per-user AI/BYOK settings (`~/.qaap/users/{login}/settings.json`). */
export const QAAP_USER_SETTINGS_API_PATH = '/qaap/api/user-settings';
/** Signed-in billing entitlements for the Starter / Pro plans. */
export const QAAP_BILLING_API_PATH = '/qaap/api/billing';
/** Create a hosted subscription checkout for the Starter or Pro monthly plan. */
export const QAAP_BILLING_CHECKOUT_API_PATH = '/qaap/api/billing/checkout';
/** Confirm a completed checkout (`checkoutId` from the return URL) after the hosted page redirects back (idempotent with webhook). */
export const QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH = '/qaap/api/billing/confirm-checkout';
/** Cancel the signed-in account's subscription at the payment provider (applies the re-read state). */
export const QAAP_BILLING_CANCEL_API_PATH = '/qaap/api/billing/cancel';
/** Read-only billing details (renewal date, card on file, invoices) of the signed-in user. */
export const QAAP_BILLING_DETAILS_API_PATH = '/qaap/api/billing/details';
/** GET `?id=<payment id>`: the receipt of one of the signed-in user's own payments, as a PDF download. */
export const QAAP_BILLING_INVOICE_PDF_API_PATH = '/qaap/api/billing/invoice-pdf';
/** Dev-only plan activate when Whop billing is not configured. */
export const QAAP_BILLING_DEV_ACTIVATE_API_PATH = '/qaap/api/billing/dev-activate';
/** Per-project resources (container memory per repository) of the signed-in owner; `repo` is `owner/name`. */
export const QAAP_PROJECT_RESOURCES_API_PATH = '/qaap/api/billing/project-resources';
/** Unauthenticated liveness/readiness probe for monitors and VPS deploy gates. */
export const QAAP_HEALTH_API_PATH = '/qaap/api/health';
export const QAAP_GITHUB_OAUTH_START_PATH = '/qaap/oauth/github/start';

/** Response of `GET` and `POST` on {@link QAAP_PROJECT_RESOURCES_API_PATH}. */
export interface QaapProjectResourcesResponse {
    readonly repo: string;
    readonly memoryGb: number;
    /** The memory choices the owner's plan allows. */
    readonly options: ReadonlyArray<number>;
    readonly plan: 'free' | 'starter' | 'pro';
}

/** `POST` body on {@link QAAP_PROJECT_RESOURCES_API_PATH}: sets the container memory of one repository. */
export interface QaapProjectResourcesUpdateRequest {
    readonly repo: string;
    readonly memoryGb: number;
}
/** Must match GitHub OAuth App «Authorization callback URL». */
export const QAAP_GITHUB_OAUTH_CALLBACK_PATH = '/qaap/oauth/github/callback';

/**
 * The HttpOnly session cookie is the ONLY session credential. The id must never reach
 * JavaScript-accessible surfaces (JSON responses, localStorage, headers): any XSS could
 * otherwise exfiltrate a 30-day session. The legacy `x-qaap-session-id` header fallback
 * and the `qaap.auth.sessionId` localStorage key were removed in July 2026 — the session
 * store persists to the /workspace volume, so the post-restart desync it papered over is gone.
 */
export const QAAP_AUTH_SESSION_COOKIE = 'qaap_sid';

export interface QaapAuthConfigResponse {
    githubOAuth: boolean;
    /** The desktop app can sign in to GitHub with a code (device flow), which needs no web OAuth. */
    githubDeviceSignIn?: boolean;
    /** Local dev: skip login gate and use a placeholder session (`QAAP_SKIP_AUTH=true`). */
    skipAuth?: boolean;
    /**
     * Short git SHA of the DEPLOYED build (`QAAP_BUILD_SHA`, baked at image build time).
     * Surfaced in the Work Hub so users and operators can tell at a glance which build is
     * actually serving — a redeploy is only "live" once this matches the pushed commit.
     * Absent in local dev.
     */
    build?: string;
    /**
     * True when the backend is a hosted/production runtime (`NODE_ENV=production` or
     * `QAAP_CLOUD_MODE` other than `local`). Work Hub uses this to hide localhost-OAuth
     * agent logins such as Cursor Agent.
     */
    productionRuntime?: boolean;
    /** The configured default agent id for new composers and routines (`QAAP_DEFAULT_AGENT_ID`); absent when unset, meaning the first available harness. */
    defaultAgentId?: string;
}

/** Public process liveness. Secrets never belong here — keep in sync with `/auth/config`. */
export interface QaapLaunchHealthResponse {
    ok: true;
    ready: boolean;
    productionRuntime: boolean;
    skipAuth: boolean;
    oauthConfigured: boolean;
    agentUidPerUser: boolean;
    build?: string;
}

export interface QaapAuthSessionUser {
    provider: 'github' | 'gitlab';
    login: string;
    name: string;
    avatarUrl?: string;
    /**
     * The numeric GitHub account id (`id` of `GET /user`). Unlike `login`, it never changes and is never
     * reused by another account. Optional: sessions created before it was recorded, non-GitHub providers,
     * skip-auth and a desktop credential without a real GitHub lookup have none. Read it through
     * {@link QaapAuthSessionUser.stableGithubId}, never directly.
     */
    githubId?: number;
}

export namespace QaapAuthSessionUser {
    /** Whether `value` is a usable GitHub account id: a positive safe integer. */
    export function isValidGithubId(value: unknown): value is number {
        return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
    }

    /**
     * The stable GitHub account id of `user`, or `undefined` when it is unknown or invalid.
     *
     * Use it to bind sensitive resources (SSH keys) to the user, not the login: a login can be renamed
     * and later claimed by someone else. When this is `undefined` the consumer must require the user to
     * sign in again instead of falling back to the login.
     *
     * The id belongs to `user`, the identity of the GitHub credential. Do not combine it with `ctx.userLogin`:
     * on the desktop app a skip-auth request carries the user's real GitHub credential (so the id is real) while
     * `userLogin` stays the skip-auth login that keys workspace paths, so the two name different identities.
     * Key anything bound to the id by the id alone.
     */
    export function stableGithubId(user: Pick<QaapAuthSessionUser, 'provider' | 'githubId'> | undefined): number | undefined {
        return user?.provider === 'github' && isValidGithubId(user.githubId) ? user.githubId : undefined;
    }
}

export interface QaapAuthSessionResponse {
    signedIn: boolean;
    user?: QaapAuthSessionUser;
    /**
     * Desktop app without a Qaap GitHub session: the user's own GitHub credential that serves the Work Hub's
     * GitHub data, by source (`gh-cli`, `env`, `oauth-session`) and the GitHub user it belongs to. Never the token.
     */
    githubCredential?: QaapAuthSessionGithubCredential;
}

export interface QaapAuthSessionGithubCredential {
    source: 'owner-token-cache' | 'env' | 'gh-cli' | 'oauth-session';
    user: QaapAuthSessionUser;
}

export interface QaapGithubRepositorySummary {
    id: number;
    fullName: string;
    owner: string;
    name: string;
    cloneUrl: string;
    htmlUrl: string;
    defaultBranch: string;
    private: boolean;
    description?: string;
    updatedAt: string;
}

export interface QaapGithubRepositoriesResponse {
    repositories: QaapGithubRepositorySummary[];
}

export interface QaapGithubOpenRepositoryResponse {
    repository: QaapGithubRepositorySummary;
    workspaceUri: string;
}

export interface QaapGithubCreateRepositoryRequest {
    name: string;
    private?: boolean;
    description?: string;
}

export interface QaapGithubOpenRepositoryRequest {
    repository: string;
}

/**
 * Background repository import (clone-by-URL or open-my-repository) on the server. Started with
 * `POST {QAAP_GITHUB_API_PATH}/workspace-jobs`, polled with `GET .../workspace-jobs/:id` and
 * cancelled with `POST .../workspace-jobs/:id/cancel`. Jobs outlive the HTTP request, so closing
 * the dialog or the proxy's request budget never kills a long clone.
 */
export type QaapGithubWorkspaceJobRequest =
    | { readonly kind: 'clone'; readonly repository: string }
    | { readonly kind: 'open'; readonly owner: string; readonly name: string };

export type QaapGithubWorkspaceJobState = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Ordered phases; `percent` is the overall progress across all of them. */
export type QaapGithubWorkspaceJobPhase =
    | 'queued'
    | 'resolving'
    | 'preparing'
    | 'cloning'
    | 'fetching'
    | 'checking-out'
    | 'finalizing'
    | 'registering'
    | 'ready';

export interface QaapGithubWorkspaceJob {
    readonly id: string;
    readonly kind: QaapGithubWorkspaceJobRequest['kind'];
    /** `owner/name` (or the raw input until the repository is resolved). */
    readonly label: string;
    readonly state: QaapGithubWorkspaceJobState;
    readonly phase: QaapGithubWorkspaceJobPhase;
    /** Overall 0-100 progress when known; absent means indeterminate. */
    readonly percent?: number;
    /** Human readable git progress, e.g. `Receiving objects: 45% (450/1000)`. */
    readonly detail?: string;
    /** Readable failure message (never contains credentials). */
    readonly error?: string;
    /** Machine readable failure code, e.g. `plan_limit` (see qaap-plan-limit.ts; legacy `plan_repo_limit`). */
    readonly errorCode?: string;
    /** Which plan boundary a `plan_limit` failure hit (`repo_limit` when absent: older servers had no other). */
    readonly limitReason?: QaapPlanLimitReason;
    /** The plan's cap behind a `plan_limit` failure (repositories or GB); absent from older servers. */
    readonly limit?: number;
    /** Display names of the active repositories counted against the cap; absent from older servers. */
    readonly activeRepositories?: string[];
    readonly result?: QaapGithubOpenRepositoryResponse;
    readonly startedAt: number;
    readonly updatedAt: number;
}

export interface QaapGithubWorkspaceJobsResponse {
    jobs: QaapGithubWorkspaceJob[];
}

export type QaapGithubPullRequestLineType = 'add' | 'del' | 'ctx';

export interface QaapGithubPullRequestLine {
    t: QaapGithubPullRequestLineType;
    n: number;
    s: string;
}

export interface QaapGithubPullRequestFile {
    f: string;
    ext: string;
    adds: number;
    dels: number;
    preview: QaapGithubPullRequestLine[];
}

/** One row of a file's diff; a `hunk` row carries the function or class its lines are in. */
export interface QaapGithubDiffLine {
    readonly t: 'add' | 'del' | 'ctx' | 'hunk';
    /** Line number before the change (absent for added lines). */
    readonly o?: number;
    /** Line number after the change (absent for removed lines). */
    readonly n?: number;
    readonly s: string;
}

export interface QaapGithubPullRequestDiffFile {
    readonly path: string;
    /** Where a renamed file was. */
    readonly previousPath?: string;
    readonly status: 'added' | 'removed' | 'renamed' | 'modified';
    readonly adds: number;
    readonly dels: number;
    /** Empty when GitHub sends no text: a binary file, a rename alone, or a diff that is too large. */
    readonly lines: readonly QaapGithubDiffLine[];
    /** The rest of this file is only on GitHub. */
    readonly truncated?: boolean;
}

/** Every changed file of a pull request, for its Code tab. */
export interface QaapGithubPullRequestFilesResponse {
    readonly files: readonly QaapGithubPullRequestDiffFile[];
    /** There are more files than were read. */
    readonly truncated?: boolean;
}

export interface QaapGithubPullRequestSummary {
    owner: string;
    repo: string;
    number: number;
    title: string;
    /** Markdown body supplied by GitHub, when the pull request includes one. */
    description?: string;
    branch: string;
    base: string;
    author: string;
    files: number;
    adds: number;
    dels: number;
    tests: 'passing' | 'failing' | 'pending' | 'unknown';
    /** GitHub lifecycle state. Inbox polling returns open PRs; the all-PRs search and webhooks also report closed/merged. */
    state?: 'open' | 'closed' | 'merged';
    /** Open PR is still a draft and is not ready for review. */
    draft?: boolean;
    htmlUrl: string;
    mergeable?: boolean;
    filesPreview: QaapGithubPullRequestFile[];
    /** ISO-8601 — used for inbox ordering (GitHub `updated_at`). */
    updatedAt: string;
    /**
     * True when the summary comes from the GitHub search API, which omits branches, diff stats,
     * mergeability and files. Fetch the detail endpoint before relying on those fields.
     */
    partial?: boolean;
    /** Detail endpoint only: the author's avatar image URL. */
    authorAvatarUrl?: string;
    /** Detail endpoint only: labels with their GitHub hex color (no `#`). */
    labels?: QaapGithubPullRequestLabel[];
    /** Detail endpoint only: users asked to review that have not reviewed yet. */
    requestedReviewers?: QaapGithubPullRequestPerson[];
    /** Detail endpoint only: latest review state per reviewer. */
    reviews?: QaapGithubPullRequestReview[];
    /** Detail endpoint only: check runs and commit statuses on the head commit. */
    checks?: QaapGithubPullRequestCheck[];
    /** Detail endpoint only: number of commits. */
    commits?: number;
    /** Detail endpoint only: issue timeline (opened, commits, reviews, comments, labels, merges…), oldest first. */
    timeline?: QaapGithubPullRequestTimelineEvent[];
}

export interface QaapGithubPullRequestLabel {
    readonly name: string;
    readonly color?: string;
}

export interface QaapGithubPullRequestPerson {
    readonly login: string;
    readonly avatarUrl?: string;
}

export interface QaapGithubPullRequestReview extends QaapGithubPullRequestPerson {
    readonly state: 'approved' | 'changes_requested' | 'commented' | 'dismissed' | 'pending';
}

export interface QaapGithubPullRequestCheck {
    readonly name: string;
    /** `queued` and `in_progress` are still running; `completed` carries a conclusion. */
    readonly status: 'queued' | 'in_progress' | 'completed';
    readonly conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | 'stale';
    readonly url?: string;
    /** Check run id (absent for legacy commit statuses). Not the Actions job id: use {@link jobId} for a job log. */
    readonly id?: number;
    /** Slug of the app that reported the check run (`github-actions`, …). */
    readonly appSlug?: string;
    /** `output.title` / `output.summary` of the check run, or the description of a commit status. */
    readonly outputTitle?: string;
    readonly outputSummary?: string;
    readonly annotationsCount?: number;
    /** GitHub Actions only: the workflow run the job belongs to, read from the check run's URL. */
    readonly workflowRunId?: number;
    /** GitHub Actions only: the job whose log `GET …/actions/jobs/{id}/logs` returns, read from the check run's URL. */
    readonly jobId?: number;
}

/** `GET /qaap/api/github/actions/job-log`: the last lines of one Actions job log. */
export interface QaapGithubJobLogResponse {
    readonly jobId: number;
    readonly text: string;
    readonly lineCount: number;
    readonly truncated: boolean;
}

/** `POST /qaap/api/github/actions/rerun-failed`: re-run only the failed jobs of one workflow run. */
export interface QaapGithubRerunFailedJobsRequest {
    readonly owner: string;
    readonly repo: string;
    readonly runId: number;
}

/** A comment longer than this is cut in the timeline. */
export const QAAP_GITHUB_TIMELINE_TEXT_LIMIT = 6000;

export interface QaapGithubPullRequestTimelineEvent {
    readonly kind: 'commented' | 'committed' | 'reviewed' | 'labeled' | 'unlabeled' | 'merged' | 'closed' | 'reopened'
        | 'review_requested' | 'ready_for_review' | 'convert_to_draft' | 'head_ref_force_pushed' | 'renamed' | 'other';
    readonly actor?: string;
    readonly actorAvatarUrl?: string;
    readonly createdAt?: string;
    /** Comment / review body, commit message headline, label name or new title. */
    readonly text?: string;
    /** `text` was cut at {@link QAAP_GITHUB_TIMELINE_TEXT_LIMIT}; the rest is at `url`. */
    readonly textTruncated?: boolean;
    readonly reviewState?: QaapGithubPullRequestReview['state'];
    readonly url?: string;
}

/** State chip of the all-pull-requests navigator; `closed` means closed without merging. */
export type QaapGithubPullRequestStateFilter = 'all' | 'open' | 'merged' | 'closed';

/** View tab of the all-pull-requests navigator. */
export type QaapGithubPullRequestViewFilter = 'all' | 'reviewing' | 'created';

export interface QaapGithubPullRequestSearchResponse {
    pullRequests: QaapGithubPullRequestSummary[];
    /** 1-based page that was served. */
    page: number;
    /** True when at least one underlying GitHub search has further pages. */
    hasMore: boolean;
    /** False when the request was rejected because the session is missing/expired. */
    signedIn: boolean;
    /** GitHub search rate limit was hit; results (if any) are the last cached copy. */
    rateLimited?: boolean;
    /** GitHub reported `incomplete_results` (search timed out on its side) or a sub-query failed. */
    incompleteResults?: boolean;
}

export interface QaapGithubPullRequestDetailResponse {
    pullRequest?: QaapGithubPullRequestSummary;
}

export interface QaapGithubPullRequestsResponse {
    pullRequests: QaapGithubPullRequestSummary[];
    /** Repo derived from the currently-open workspace (when detectable). */
    currentRepository?: QaapGithubRepositorySummary;
    /** False when the request was rejected because the session is missing/expired. */
    signedIn: boolean;
}

export interface QaapGithubMergePullRequestRequest {
    owner: string;
    repo: string;
    number: number;
}

export interface QaapGithubMergePullRequestResponse {
    merged: boolean;
    message: string;
    sha?: string;
}

export type QaapGithubPullRequestReviewVerdict = 'approve' | 'comment' | 'request_changes';

/** Something the user writes on a pull request from Qaaq; it is published on GitHub as them. */
export type QaapGithubPullRequestWriteRequest = {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly body: string;
} & (
    | { readonly action: 'comment' }
    | { readonly action: 'review'; readonly verdict: QaapGithubPullRequestReviewVerdict }
    /** `previousBody`: the text the edit started from; a description changed on GitHub meanwhile is not overwritten. */
    | { readonly action: 'description'; readonly previousBody: string }
);

/** GitHub's limit for a comment, a review and a description. */
export const QAAP_GITHUB_BODY_MAX_LENGTH = 65_536;

/** State filter for the Work Hub Issues navigator. */
export type QaapGithubIssueStateFilter = 'open' | 'closed' | 'all';

/** Involvement filter for the Work Hub Issues navigator. */
export type QaapGithubIssueInvolvementFilter = 'all' | 'assigned' | 'created' | 'mentioned';

/** Sort order for the Work Hub Issues navigator. */
export type QaapGithubIssueSort = 'updated' | 'newest' | 'oldest' | 'comments';

export interface QaapGithubIssueSummary {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly title: string;
    readonly body?: string;
    readonly state: 'open' | 'closed';
    readonly author: string;
    readonly authorAvatarUrl?: string;
    readonly labels: readonly QaapGithubPullRequestLabel[];
    readonly assignees: readonly QaapGithubPullRequestPerson[];
    readonly comments: number;
    readonly htmlUrl: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface QaapGithubIssueComment {
    readonly id: number;
    readonly author: string;
    readonly authorAvatarUrl?: string;
    readonly body: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly htmlUrl?: string;
}

export interface QaapGithubIssueSearchResponse {
    readonly issues: QaapGithubIssueSummary[];
    /** 1-based page that was served. */
    readonly page: number;
    /** True when GitHub has further pages matching the query. */
    readonly hasMore: boolean;
    /** Total count reported by GitHub search (capped at 1000). */
    readonly totalCount: number;
    /** False when the request was rejected because the session is missing/expired. */
    readonly signedIn: boolean;
    /** GitHub search rate limit was hit. */
    readonly rateLimited?: boolean;
    /** GitHub reported `incomplete_results`. */
    readonly incompleteResults?: boolean;
    readonly error?: string;
}

export interface QaapGithubIssueDetailResponse {
    readonly issue?: QaapGithubIssueSummary;
    readonly comments: QaapGithubIssueComment[];
}

/** GitHub pull request linked to an agent conversation thread. */
export interface QaapLinkedPullRequest {
    readonly owner: string;
    readonly repo: string;
    /** Set when known (webhook or manual link); omitted for branch-only auto-link. */
    readonly number?: number;
    readonly branch?: string;
    readonly title?: string;
    /** Omitted for legacy/branch-only links whose current GitHub state has not been resolved. */
    readonly state?: 'open' | 'closed' | 'merged';
    readonly draft?: boolean;
    readonly tests?: 'passing' | 'failing' | 'pending' | 'unknown';
    readonly mergeable?: boolean;
}

/** SSE payload when GitHub notifies the IDE about pull-request activity. */
export type QaapGithubInboxEvent =
    | {
        readonly type: 'pull_request';
        readonly action: string;
        readonly pullRequest: QaapGithubPullRequestSummary;
        readonly linkedConversationCount: number;
    }
    | { readonly type: 'inbox_refresh' };

/** Per-repository agent/dev session snapshot (hub + KPI). */
export interface QaapProjectSessionSummary {
    /** Stable key, e.g. `github:owner/repo` or `ws:file:///path`. */
    readonly repoKey: string;
    /**
     * `file:` URI of the session owner's on-disk clone, derived server-side at read time and
     * present only when the repository is actually cloned. This is the AUTHORITATIVE project
     * path for hub entries: without it the client could only guess from the open workspace,
     * which on hosted deployments is the multi-repo container — never a usable cwd.
     */
    readonly workspaceUri?: string;
    readonly branch: string;
    readonly tokens?: string;
    readonly cost?: string;
    readonly agentState?: 'idle' | 'working' | 'review';
    readonly lastTask?: string;
    readonly lastActiveAt?: string;
    readonly previewUrl?: string;
    readonly bootstrapPhase?: string;
}

export interface QaapProjectSessionsResponse {
    readonly sessions: QaapProjectSessionSummary[];
    /**
     * `github:owner/repo` (lower-cased) of projects the user removed and has not imported again. The hub
     * hides every card that resolves to one of them, whatever key it came from (path-keyed rows,
     * recent workspaces, conversation cwds).
     */
    readonly removedProjects?: string[];
}

export interface QaapProjectSessionUpsertRequest {
    readonly repoKey: string;
    readonly branch?: string;
    readonly tokens?: string;
    readonly cost?: string;
    readonly agentState?: QaapProjectSessionSummary['agentState'];
    readonly lastTask?: string;
    readonly previewUrl?: string;
    readonly bootstrapPhase?: string;
}

/** Error code of a 401 from the repository endpoints when the desktop app has no GitHub session yet. */
export const QAAP_GITHUB_SIGN_IN_REQUIRED_CODE = 'github_sign_in_required';
